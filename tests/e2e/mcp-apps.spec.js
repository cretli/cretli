import { test, expect } from '@playwright/test';
import { addWidgetRows, removeWidgetRows } from './widget-store-seed.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  cretliCsrfHeaders,
  createChatViaApi,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
  fetchChatHistory,
} from './chat-e2e-helpers.js';

/**
 * Sandbox host (`cr-mcp-app`) against the real app and the real proxy route (docs/mcp-apps.md,
 * "Front"). The test resource is a minimal MCP Apps View written by hand: it speaks the JSON-RPC
 * protocol directly and records what it receives on `window.__view`, so the test can drive it
 * from inside its frame. The first two tests stub the widget instance read and the session. In the
 * allowlist and re-consent tests the security decision is real end to end: the widget instance is
 * seeded into the real widget store, the real `/api/chat-widget-security` routes hold the allowlist
 * and consents, and `sandbox-session`, the trust card and its human answer are never stubbed. Only
 * the presentation part of the instance read (`host.mediaUrl`, tool name, declared CSP) is stubbed,
 * because it normally comes from a live managed tool call.
 */

const WIDGET_ID = 'mcp-app-e2e-1';
const MESSAGE_TEXT = 'Hello from the MCP App View';
const E2E_DATA_DIR = process.env.CHAT_E2E_DATA_DIR || path.resolve('.tmp/e2e-data');
const E2E_TOKEN = 'e2e-session-token-1234567890abcdef1234567890';

const VIEW_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>e2e view</title></head>
<body><div id="init"></div><div id="result"></div><div id="ctx"></div>
<script>
(function () {
  var nextId = 1;
  var pending = {};
  var state = { contexts: [], teardown: false };
  window.__view = state;
  function send(msg) { window.parent.postMessage(msg, '*'); }
  window.viewRequest = function (method, params) {
    var id = nextId++;
    return new Promise(function (resolve) {
      pending[id] = resolve;
      send({ jsonrpc: '2.0', id: id, method: method, params: params || {} });
    });
  };
  window.viewNotify = function (method, params) { send({ jsonrpc: '2.0', method: method, params: params || {} }); };
  window.addEventListener('message', function (event) {
    if (event.source !== window.parent) return;
    var msg = event.data;
    if (!msg || msg.jsonrpc !== '2.0') return;
    if (msg.id !== undefined && !msg.method) {
      var resolve = pending[msg.id];
      delete pending[msg.id];
      if (resolve) resolve(msg);
      return;
    }
    if (msg.method === 'ui/notifications/tool-input') state.toolInput = msg.params;
    else if (msg.method === 'ui/notifications/tool-result') {
      state.toolResult = msg.params;
      document.getElementById('result').textContent = JSON.stringify(msg.params.structuredContent);
    } else if (msg.method === 'ui/notifications/host-context-changed') {
      state.contexts.push(msg.params);
      document.getElementById('ctx').textContent = JSON.stringify(msg.params);
    } else if (msg.method === 'ui/resource-teardown') {
      state.teardown = true;
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
    }
  });
  var probe = {};
  try { probe.cookie = 'read:' + document.cookie; } catch (e) { probe.cookie = 'blocked:' + e.name; }
  try { probe.storage = 'read:' + String(window.localStorage.getItem('cretli-e2e-secret')); } catch (e) { probe.storage = 'blocked:' + e.name; }
  try { probe.proxyDom = 'read:' + window.parent.document.title; } catch (e) { probe.proxyDom = 'blocked:' + e.name; }
  try { probe.topDom = 'read:' + window.top.document.title; } catch (e) { probe.topDom = 'blocked:' + e.name; }
  probe.origin = String(self.origin);
  state.probe = probe;
  window.viewRequest('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'e2e-view', version: '1' }, appCapabilities: {} }).then(function (res) {
    state.init = res.result || null;
    document.getElementById('init').textContent = res.result ? res.result.protocolVersion : 'error';
    window.viewNotify('ui/notifications/initialized', {});
  });
})();
</script></body></html>`;


/**
 * Seeds `mcp-app` instances into the real widget store (it re-reads its file on every call). The
 * type is server-only, so no public route can create one without a live MCP tool call.
 * @param {Array<Record<string, any>>} items
 */
async function seedWidgets(items) {
  await addWidgetRows(items.map((item) => ({ state: 'live', createdAt: new Date().toISOString(), createdBy: 'server', ...item })));
}

/** @param {string[]} ids */
async function unseedWidgets(ids) {
  await removeWidgetRows(ids);
}

/** Real allowlist API (human-only PUT). @param {import('@playwright/test').APIRequestContext} request @param {string[]} servers */
async function putAllowlist(request, servers) {
  const res = await request.put('/api/chat-widget-security/allowlist', { headers: await cretliCsrfHeaders(request), data: { servers } });
  expect(res.ok(), `allowlist PUT ${res.status()}`).toBeTruthy();
}

/** @param {import('@playwright/test').APIRequestContext} request */
async function getAllowlist(request) {
  const res = await request.get('/api/chat-widget-security');
  expect(res.ok()).toBeTruthy();
  return /** @type {string[]} */ ((await res.json()).allowlist || []);
}

/** Real trust gate call, as the host page makes it. @param {import('@playwright/test').APIRequestContext} request */
async function openRealSession(request, widgetId, chatId, body) {
  const res = await request.post(`/api/chat-widgets/${widgetId}/sandbox-session`, { headers: await cretliCsrfHeaders(request), data: { chatId, ...body } });
  return { status: res.status(), body: await res.json() };
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} chatId
 */
async function openChat(page, chatId) {
  await ensureSidebarOpen(page);
  const row = page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chatId}"]`).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('.chat-tab-pane.active')).toBeVisible();
}

/**
 * The View frame: an `about:srcdoc` child of the `/sandbox-proxy` frame.
 * @param {import('@playwright/test').Page} page
 */
async function waitForFrames(page) {
  /** @type {{ proxy: import('@playwright/test').Frame, view: import('@playwright/test').Frame } | null} */
  let found = null;
  await expect.poll(() => {
    const proxy = page.frames().find((frame) => frame.url().includes('/sandbox-proxy?'));
    const view = proxy?.childFrames().find((frame) => frame.url() === 'about:srcdoc');
    found = proxy && view ? { proxy, view } : null;
    return Boolean(found);
  }, { timeout: 30_000 }).toBe(true);
  return /** @type {{ proxy: import('@playwright/test').Frame, view: import('@playwright/test').Frame }} */ (/** @type {unknown} */ (found));
}

test('mcp-app View renders in an isolated sandbox and talks to Cretli over the bridge', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, { title: 'mcp-apps-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
  const sha = createHash('sha256').update(VIEW_HTML).digest('hex');
  const mediaUrl = `/api/chats/${encodeURIComponent(chat.id)}/mcp-apps/${sha}.html`;
  const sidecarDir = path.join(E2E_DATA_DIR, 'chat-media', chat.id, 'mcp-apps');
  /** @type {Array<{ url: string, body: any }>} */
  const toolCallRequests = [];

  try {
    await fs.mkdir(sidecarDir, { recursive: true });
    await fs.writeFile(path.join(sidecarDir, `${sha}.html`), VIEW_HTML);

    await page.route(`**/api/chat-widgets/${WIDGET_ID}?*`, (route) => route.fulfill({
      json: {
        item: {
          id: WIDGET_ID,
          chatId: chat.id,
          type: 'mcp-app',
          state: 'live',
          createdBy: 'server',
          createdAt: new Date().toISOString(),
          props: { server_id: 'e2e-server', resource_uri: 'ui://e2e/view.html', call_id: 'call-1' },
          host: {
            mediaUrl,
            toolName: 'get-time',
            toolInput: { tz: 'UTC' },
            toolResult: { content: [{ type: 'text', text: '12:00' }], structuredContent: { time: '12:00' } },
            tools: [{ name: 'app_tool', visibility: ['app'] }, { name: 'model_only_tool', visibility: ['model'] }],
          },
        },
      },
    }));
    await page.route(`**/api/chat-widgets/${WIDGET_ID}/sandbox-session*`, (route) => {
      if (route.request().method() === 'DELETE') return route.fulfill({ json: { ok: true } });
      return route.fulfill({
        json: {
          ok: true,
          status: 'allowed',
          token: E2E_TOKEN,
          csp: {},
          permissions: [],
          limits: { maxHtmlBytes: 2 * 1024 * 1024, toolCallsPerMinute: 30, maxActivePerChat: 8 },
        },
      });
    });
    await page.route(`**/api/chat-widgets/${WIDGET_ID}/sandbox-audit`, (route) => route.fulfill({ json: { ok: true, accepted: 1 } }));
    await page.route(`**/api/chat-widgets/${WIDGET_ID}/tools-call`, (route) => {
      toolCallRequests.push({
        url: route.request().url(),
        body: route.request().postDataJSON(),
        token: route.request().headers()['x-cretli-widget-token'] || '',
      });
      return route.fulfill({ json: { ok: true, result: { content: [{ type: 'text', text: 'pong' }] } } });
    });

    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: await cretliCsrfHeaders(page.request),
      data: {
        cursorSessionId: chat.cursorSessionId || '',
        events: [{ rec: { kind: 'sdk', event: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `cretli-widget id=${WIDGET_ID}` }] } }, createdAt: new Date().toISOString() } }],
      },
    });
    expect(post.ok()).toBeTruthy();

    // Secrets of the Cretli origin the View must not reach.
    await page.evaluate(() => {
      localStorage.setItem('cretli-e2e-secret', 's3cret');
      document.cookie = 'cretli_e2e_probe=visible-to-cretli-only; path=/';
    });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);

    const pane = page.locator('.chat-tab-pane.active');
    const host = pane.locator('cr-mcp-app');
    await expect(host).toHaveCount(1);
    const frameEl = host.locator('iframe.frame');
    await expect(frameEl).toHaveAttribute('sandbox', 'allow-scripts allow-forms');
    await expect(frameEl).toHaveAttribute('src', /^\/sandbox-proxy\?/);
    const { proxy, view } = await waitForFrames(page);

    // ui/initialize + tool-input + tool-result
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.init?.protocolVersion)).toBe('2026-01-26');
    await expect.poll(() => view.evaluate(() => JSON.stringify(/** @type {any} */ (window).__view.toolResult?.structuredContent))).toBe('{"time":"12:00"}');
    expect(await view.evaluate(() => /** @type {any} */ (window).__view.toolInput)).toEqual({ arguments: { tz: 'UTC' } });
    const init = await view.evaluate(() => /** @type {any} */ (window).__view.init);
    expect(init.hostInfo.name).toBe('Cretli');
    expect(init.hostContext.theme).toBe('dark');
    expect(init.hostContext.locale).toBe('en');
    expect(init.hostContext.styles.variables['--color-background-primary']).toBeTruthy();
    expect(init.hostContext.safeAreaInsets).toEqual(expect.objectContaining({ top: expect.any(Number) }));

    // Isolation: the proxy and the View are opaque origins without access to Cretli storage.
    const probe = await view.evaluate(() => /** @type {any} */ (window).__view.probe);
    expect(probe.origin).toBe('null');
    expect(probe.cookie).toMatch(/^blocked:/);
    expect(probe.storage).toMatch(/^blocked:/);
    expect(probe.proxyDom).toMatch(/^blocked:/);
    expect(probe.topDom).toMatch(/^blocked:/);
    expect(await proxy.evaluate(() => String(self.origin))).toBe('null');
    expect(await proxy.evaluate(() => { try { return `read:${document.cookie}`; } catch (e) { return `blocked:${/** @type {Error} */ (e).name}`; } })).toMatch(/^blocked:/);
    expect(await proxy.evaluate(() => { try { return `read:${localStorage.getItem('cretli-e2e-secret')}`; } catch (e) { return `blocked:${/** @type {Error} */ (e).name}`; } })).toMatch(/^blocked:/);
    expect(await page.evaluate(() => document.cookie.includes('cretli_e2e_probe'))).toBe(true);

    // size-changed resizes the iframe.
    await view.evaluate(() => /** @type {any} */ (window).viewNotify('ui/notifications/size-changed', { width: 400, height: 333 }));
    await expect.poll(() => frameEl.evaluate((el) => /** @type {HTMLElement} */ (el).style.height)).toBe('333px');
    await view.evaluate(() => /** @type {any} */ (window).viewNotify('ui/notifications/size-changed', { height: 150 }));
    await expect.poll(() => frameEl.evaluate((el) => /** @type {HTMLElement} */ (el).style.height)).toBe('150px');

    // ui/message fills the composer and never sends.
    const historyBefore = (await fetchChatHistory(page.request, chat.id)).length;
    const reply = await view.evaluate((text) => /** @type {any} */ (window).viewRequest('ui/message', { role: 'user', content: [{ type: 'text', text }] }), MESSAGE_TEXT);
    expect(reply.result).toEqual({});
    await expect.poll(() => page.evaluate(() => /** @type {any} */ (document.querySelector('.chat-tab-pane.active'))?._sendBar?.input?.value || '')).toBe(MESSAGE_TEXT);
    await page.waitForTimeout(1_000);
    expect((await fetchChatHistory(page.request, chat.id)).length).toBe(historyBefore);
    await expect(pane.getByText(MESSAGE_TEXT, { exact: true })).toHaveCount(0);

    // tools/call: a model-only tool is refused before any request; an app tool reaches the route.
    const denied = await view.evaluate(() => /** @type {any} */ (window).viewRequest('tools/call', { name: 'model_only_tool', arguments: {} }));
    expect(denied.error.code).toBe(-32001);
    expect(denied.error.message).toMatch(/visibility/);
    expect(toolCallRequests).toEqual([]);
    const allowed = await view.evaluate(() => /** @type {any} */ (window).viewRequest('tools/call', { name: 'app_tool', arguments: { q: 1 } }));
    expect(allowed.result).toEqual({ content: [{ type: 'text', text: 'pong' }] });
    expect(toolCallRequests.map((request) => ({ body: request.body, token: request.token }))).toEqual([
      { body: { chatId: chat.id, name: 'app_tool', arguments: { q: 1 } }, token: E2E_TOKEN },
    ]);

    // ui/open-link asks the user first; a declined link reports isError.
    const linkReply = view.evaluate(() => /** @type {any} */ (window).viewRequest('ui/open-link', { url: 'https://example.com/docs' }));
    const linkDialog = page.locator('cr-dialog').filter({ has: page.locator('[data-mcp-app-link-cancel]') });
    await expect(linkDialog).toContainText('https://example.com/docs');
    // Over the page, not inside the scrolled chat history.
    expect(await linkDialog.locator('.backdrop').boundingBox()).toEqual({ x: 0, y: 0, ...page.viewportSize() });
    await linkDialog.locator('[data-mcp-app-link-cancel]').click();
    await expect(linkDialog).toHaveCount(0);
    expect((await linkReply).result).toEqual({ isError: true });

    // ui/request-display-mode: right after the user click above, transient activation grants fullscreen
    // with the persistent origin label; without activation the confirmation dialog is shown.
    await view.evaluate(() => { /** @type {any} */ (window).__notReloaded = true; });
    const fullscreenPromise = view.evaluate(() => /** @type {any} */ (window).viewRequest('ui/request-display-mode', { mode: 'fullscreen' }));
    const confirmBtn = page.locator('[data-mcp-app-fullscreen-allow]');
    const settled = await Promise.race([
      fullscreenPromise.then((res) => ({ kind: 'done', res })),
      confirmBtn.waitFor({ state: 'visible', timeout: 5_000 }).then(() => ({ kind: 'ask' })).catch(() => ({ kind: 'timeout' })),
    ]);
    if (settled.kind === 'ask') await confirmBtn.click();
    const fullscreen = await fullscreenPromise;
    expect(fullscreen.result).toEqual({ mode: 'fullscreen' });
    await expect(host).toHaveAttribute('display-mode', 'fullscreen');
    await expect(host.locator('[data-mcp-app-origin]')).toBeVisible();
    const viewport = page.viewportSize();
    await expect.poll(() => host.locator('.shell').boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
    // A question of the View must open above its full-screen overlay.
    const fullscreenLink = view.evaluate(() => /** @type {any} */ (window).viewRequest('ui/open-link', { url: 'https://example.com/full' }));
    await expect(linkDialog).toContainText('https://example.com/full');
    await linkDialog.locator('[data-mcp-app-link-cancel]').click();
    expect((await fullscreenLink).result).toEqual({ isError: true });
    await host.locator('[data-mcp-app-exit-fullscreen]').click();
    await expect(host).toHaveAttribute('display-mode', 'inline');
    expect((await host.locator('.shell').boundingBox()).width).toBeLessThan(viewport.width);
    expect(await view.evaluate(() => /** @type {any} */ (window).__notReloaded)).toBe(true);

    // Theme and language changes in Cretli reach the View through host-context-changed.
    await page.evaluate(() => {
      localStorage.setItem('cretli-theme', 'light');
      window.dispatchEvent(new StorageEvent('storage', { key: 'cretli-theme' }));
    });
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.contexts.some((c) => c.theme === 'light'))).toBe(true);
    const themed = await view.evaluate(() => /** @type {any} */ (window).__view.contexts.find((c) => c.theme === 'light'));
    expect(themed.styles.variables['--color-background-primary']).not.toBe(init.hostContext.styles.variables['--color-background-primary']);
    await page.evaluate(() => {
      const select = /** @type {any} */ (document.getElementById('lang-select'));
      select.value = 'pl';
      select.dispatchEvent(new Event('change'));
    });
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.contexts.some((c) => c.locale === 'pl'))).toBe(true);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(path.join(E2E_DATA_DIR, 'chat-media', chat.id), { recursive: true, force: true });
  }
});

test('tool_call.ui mounts the real cr-chat-widget path without host enrichment', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, { title: 'mcp-apps-tool-call-ui-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
  const widgetId = 'mcp-app-e2e-tool-call-ui';
  const sha = createHash('sha256').update(VIEW_HTML).digest('hex');
  const mediaUrl = `/api/chats/${encodeURIComponent(chat.id)}/mcp-apps/${sha}.html`;
  const sidecarDir = path.join(E2E_DATA_DIR, 'chat-media', chat.id, 'mcp-apps');

  try {
    await fs.mkdir(sidecarDir, { recursive: true });
    await fs.writeFile(path.join(sidecarDir, `${sha}.html`), VIEW_HTML);
    await seedWidgets([{ id: widgetId, chatId: chat.id, type: 'mcp-app', props: { server_id: 'e2e-server', resource_uri: 'ui://e2e/tool-call.html', call_id: 'call-tool-ui' } }]);
    await page.route(`**/api/chat-widgets/${widgetId}/sandbox-session*`, (route) => {
      if (route.request().method() === 'DELETE') return route.fulfill({ json: { ok: true } });
      return route.fulfill({ json: { ok: true, status: 'allowed', token: E2E_TOKEN, csp: {}, permissions: [], limits: { maxHtmlBytes: 2 * 1024 * 1024, toolCallsPerMinute: 30, maxActivePerChat: 8 } } });
    });
    await page.route(`**/api/chat-widgets/${widgetId}/sandbox-audit`, (route) => route.fulfill({ json: { ok: true, accepted: 1 } }));

    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: await cretliCsrfHeaders(page.request),
      data: {
        cursorSessionId: chat.cursorSessionId || '',
        events: [{ rec: { kind: 'sdk', event: {
          type: 'tool_call', call_id: 'call-tool-ui', name: 'get-time', status: 'completed', args: { tz: 'UTC' },
          result: { output: '12:00', ok: true, content: [{ type: 'text', text: '12:00' }], structuredContent: { time: '12:00' }, isError: false },
          ui: { uri: 'ui://e2e/tool-call.html', mediaUrl, widgetId },
        } }, createdAt: new Date().toISOString() }],
      },
    });
    expect(post.ok()).toBeTruthy();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);
    const host = page.locator('.chat-tab-pane.active cr-mcp-app');
    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();
    // The default compact display keeps the View out of the stream until its tile is opened.
    await page.locator('.chat-tab-pane.active .sdk-tool-tile[data-call-id="call-tool-ui"]').click();
    await expect(host).toHaveCount(1);
    await expect(host).toBeVisible();
    const { view } = await waitForFrames(page);
    await expect.poll(() => view.evaluate(() => JSON.stringify(/** @type {any} */ (window).__view.toolResult?.structuredContent))).toBe('{"time":"12:00"}');
    await expect.poll(() => view.evaluate(() => JSON.stringify(/** @type {any} */ (window).__view.toolResult?.content))).toBe('[{"type":"text","text":"12:00"}]');
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.toolResult?.isError)).toBe(false);
  } finally {
    await unseedWidgets([widgetId]);
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(path.join(E2E_DATA_DIR, 'chat-media', chat.id), { recursive: true, force: true });
  }
});

test('domain outside CSP is blocked by the sandbox proxy CSP header', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, { title: 'mcp-apps-csp-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
  const widgetId = 'mcp-app-e2e-csp';
  const sha = createHash('sha256').update(VIEW_HTML).digest('hex');
  const mediaUrl = `/api/chats/${encodeURIComponent(chat.id)}/mcp-apps/${sha}.html`;
  const sidecarDir = path.join(E2E_DATA_DIR, 'chat-media', chat.id, 'mcp-apps');
  /** @type {string[]} */
  const blockedDomainRequests = [];
  let proxyCspHeader = '';

  const onRequest = (/** @type {import('@playwright/test').Request} */ req) => {
    if (req.url().includes('blocked-outside-csp.example.com')) blockedDomainRequests.push(req.url());
  };
  const onResponse = (/** @type {import('@playwright/test').Response} */ res) => {
    if (res.url().includes('/sandbox-proxy?')) proxyCspHeader = res.headers()['content-security-policy'] || '';
  };
  page.on('request', onRequest);
  page.on('response', onResponse);

  try {
    await fs.mkdir(sidecarDir, { recursive: true });
    await fs.writeFile(path.join(sidecarDir, `${sha}.html`), VIEW_HTML);

    await page.route(`**/api/chat-widgets/${widgetId}?*`, (route) => route.fulfill({
      json: {
        item: {
          id: widgetId,
          chatId: chat.id,
          type: 'mcp-app',
          state: 'live',
          createdBy: 'server',
          createdAt: new Date().toISOString(),
          props: { server_id: 'e2e-server', resource_uri: 'ui://e2e/csp.html', call_id: 'call-csp' },
          host: { mediaUrl, toolName: 'csp-check' },
        },
      },
    }));
    await page.route(`**/api/chat-widgets/${widgetId}/sandbox-session*`, (route) => {
      if (route.request().method() === 'DELETE') return route.fulfill({ json: { ok: true } });
      return route.fulfill({
        json: {
          ok: true,
          status: 'allowed',
          token: E2E_TOKEN,
          csp: {},
          permissions: [],
          limits: { maxHtmlBytes: 2 * 1024 * 1024, toolCallsPerMinute: 30, maxActivePerChat: 8 },
        },
      });
    });
    await page.route(`**/api/chat-widgets/${widgetId}/sandbox-audit`, (route) => route.fulfill({ json: { ok: true, accepted: 1 } }));

    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: await cretliCsrfHeaders(page.request),
      data: {
        cursorSessionId: chat.cursorSessionId || '',
        events: [{ rec: { kind: 'sdk', event: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `cretli-widget id=${widgetId}` }] } }, createdAt: new Date().toISOString() } }],
      },
    });
    expect(post.ok()).toBeTruthy();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);

    const { view } = await waitForFrames(page);
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.init?.protocolVersion)).toBe('2026-01-26');
    expect(proxyCspHeader).toContain("connect-src 'none'");

    const attempt = await view.evaluate(() => new Promise((resolve) => {
      /** @type {{ directive: string, blockedURI: string } | null} */
      let violation = null;
      document.addEventListener('securitypolicyviolation', (event) => {
        violation = { directive: event.effectiveDirective, blockedURI: event.blockedURI };
      }, { once: true });
      fetch('https://blocked-outside-csp.example.com/probe')
        .then(() => resolve({ blocked: false, violation }))
        .catch((err) => setTimeout(() => resolve({ blocked: true, error: String(err), violation }), 50));
    }));
    expect(attempt.blocked).toBe(true);
    expect(attempt.violation?.directive).toContain('connect-src');
    expect(blockedDomainRequests).toEqual([]);
  } finally {
    page.off('request', onRequest);
    page.off('response', onResponse);
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(path.join(E2E_DATA_DIR, 'chat-media', chat.id), { recursive: true, force: true });
  }
});

test('MCP server outside the allowlist renders the text fallback instead of an iframe', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, { title: 'mcp-apps-allowlist-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
  const widgetId = 'mcp-app-e2e-untrusted';
  const serverId = 'untrusted-e2e-server';
  const sha = createHash('sha256').update(VIEW_HTML).digest('hex');
  const mediaUrl = `/api/chats/${encodeURIComponent(chat.id)}/mcp-apps/${sha}.html`;
  const sidecarDir = path.join(E2E_DATA_DIR, 'chat-media', chat.id, 'mcp-apps');
  const originalAllowlist = await getAllowlist(page.request);

  try {
    await fs.mkdir(sidecarDir, { recursive: true });
    await fs.writeFile(path.join(sidecarDir, `${sha}.html`), VIEW_HTML);
    await seedWidgets([{ id: widgetId, chatId: chat.id, type: 'mcp-app', props: { server_id: serverId, resource_uri: 'ui://untrusted/view.html', call_id: 'call-untrusted' } }]);
    await putAllowlist(page.request, originalAllowlist.filter((id) => id !== serverId));

    // Only presentation data of the instance read is stubbed; the verdict below comes from the server.
    await page.route(`**/api/chat-widgets/${widgetId}?*`, (route) => route.fulfill({
      json: {
        item: {
          id: widgetId, chatId: chat.id, type: 'mcp-app', state: 'live', createdBy: 'server', createdAt: new Date().toISOString(),
          props: { server_id: serverId, resource_uri: 'ui://untrusted/view.html', call_id: 'call-untrusted' },
          host: { mediaUrl, toolName: 'untrusted-tool' },
        },
      },
    }));
    let realVerdict = '';
    page.on('response', async (res) => {
      if (res.url().includes(`/api/chat-widgets/${widgetId}/sandbox-session`) && res.request().method() === 'POST') {
        realVerdict = String((await res.json().catch(() => ({}))).status || '');
      }
    });

    // The real gate refuses the server (no token is issued).
    const refused = await openRealSession(page.request, widgetId, chat.id, { resourceHash: sha });
    expect(refused.body).toEqual({ ok: false, status: 'not_allowlisted', serverId });

    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: await cretliCsrfHeaders(page.request),
      data: {
        cursorSessionId: chat.cursorSessionId || '',
        events: [{ rec: { kind: 'sdk', event: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `cretli-widget id=${widgetId}` }] } }, createdAt: new Date().toISOString() } }],
      },
    });
    expect(post.ok()).toBeTruthy();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);

    const host = page.locator('.chat-tab-pane.active cr-mcp-app');
    await expect(host).toHaveCount(1);
    const fallback = host.locator('[data-mcp-app-trust="not_allowlisted"]');
    await expect(fallback).toBeVisible();
    await expect(fallback).toContainText(serverId);
    await expect(host.locator('iframe.frame')).toHaveCount(0);
    expect(page.frames().filter((frame) => frame.url().includes('/sandbox-proxy'))).toHaveLength(0);
    expect(realVerdict).toBe('not_allowlisted');

    // Control: the same widget renders once the real allowlist API admits the server.
    await putAllowlist(page.request, [...originalAllowlist, serverId]);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);
    const { view } = await waitForFrames(page);
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.init?.protocolVersion)).toBe('2026-01-26');
  } finally {
    await putAllowlist(page.request, originalAllowlist);
    await unseedWidgets([widgetId]);
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(path.join(E2E_DATA_DIR, 'chat-media', chat.id), { recursive: true, force: true });
  }
});

test('changing the View resource hash requires re-consent before rendering', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, { title: 'mcp-apps-reconsent-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
  const widgetId = 'mcp-app-e2e-v2';
  const serverId = 'trusted-e2e-server';
  const csp = { connectDomains: ['https://api.example.com'] };
  const viewV2Html = VIEW_HTML.replace('e2e view', 'e2e view v2');
  const shaV1 = createHash('sha256').update(VIEW_HTML).digest('hex');
  const shaV2 = createHash('sha256').update(viewV2Html).digest('hex');
  expect(shaV2).not.toBe(shaV1);
  const mediaUrlV2 = `/api/chats/${encodeURIComponent(chat.id)}/mcp-apps/${shaV2}.html`;
  const sidecarDir = path.join(E2E_DATA_DIR, 'chat-media', chat.id, 'mcp-apps');
  const originalAllowlist = await getAllowlist(page.request);
  const humanHeaders = await cretliCsrfHeaders(page.request);
  /** @param {string} consentId */
  const answerConsent = (consentId) => page.request.post(`/api/chat-widget-security/consent/${consentId}`, { headers: humanHeaders, data: { chatId: chat.id, decision: 'allow' } });

  try {
    await fs.mkdir(sidecarDir, { recursive: true });
    await fs.writeFile(path.join(sidecarDir, `${shaV1}.html`), VIEW_HTML);
    await fs.writeFile(path.join(sidecarDir, `${shaV2}.html`), viewV2Html);
    await seedWidgets([{ id: widgetId, chatId: chat.id, type: 'mcp-app', props: { server_id: serverId, resource_uri: 'ui://e2e/view.html', call_id: 'call-v2' } }]);
    await putAllowlist(page.request, [...originalAllowlist.filter((id) => id !== serverId), serverId]);

    // Prior grant through the real registry: v1 asks, the human route answers, v1 is then admitted.
    const first = await openRealSession(page.request, widgetId, chat.id, { resourceHash: shaV1, csp });
    expect(first.body.status).toBe('consent_required');
    expect((await answerConsent(first.body.consentId)).ok()).toBeTruthy();
    const granted = await openRealSession(page.request, widgetId, chat.id, { resourceHash: shaV1, csp });
    expect(granted.body.ok).toBe(true);
    const release = await page.request.delete(`/api/chat-widgets/${widgetId}/sandbox-session?chatId=${encodeURIComponent(chat.id)}`, {
      headers: { ...humanHeaders, 'x-cretli-widget-token': granted.body.token },
    });
    expect(release.ok()).toBeTruthy();

    // Only presentation data of the instance read is stubbed (the V2 resource it points to).
    await page.route(`**/api/chat-widgets/${widgetId}?*`, (route) => route.fulfill({
      json: {
        item: {
          id: widgetId, chatId: chat.id, type: 'mcp-app', state: 'live', createdBy: 'server', createdAt: new Date().toISOString(),
          props: { server_id: serverId, resource_uri: 'ui://e2e/view.html', call_id: 'call-v2' },
          host: { mediaUrl: mediaUrlV2, toolName: 'get-time', csp },
        },
      },
    }));

    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: humanHeaders,
      data: {
        cursorSessionId: chat.cursorSessionId || '',
        events: [{ rec: { kind: 'sdk', event: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `cretli-widget id=${widgetId}` }] } }, createdAt: new Date().toISOString() } }],
      },
    });
    expect(post.ok()).toBeTruthy();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);

    const pane = page.locator('.chat-tab-pane.active');
    const host = pane.locator('cr-mcp-app');
    await expect(host).toHaveCount(1);

    // The real gate blocks v2 (stale grant): notice shown, no iframe, a real trust card is pending.
    await expect(host.locator('[data-mcp-app-trust="consent_required"]')).toBeVisible();
    await expect(host.locator('iframe.frame')).toHaveCount(0);
    const liveCards = async () => {
      const res = await page.request.get(`/api/chat-widgets?chatId=${encodeURIComponent(chat.id)}`);
      return /** @type {any[]} */ ((await res.json()).items || []).filter((row) => row.type === 'consent' && row.state === 'live');
    };
    await expect.poll(async () => (await liveCards()).length).toBe(1);
    const [card] = await liveCards();
    expect(card.props.kind).toBe('widget_trust');
    expect(card.consent.changed).toBe(true);

    // The card is in the chat history (server-written meta record); reload shows it.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);
    const consentCard = pane.locator(`cr-chat-widget[data-widget-id="${card.id}"] [data-consent-widget]`);
    await expect(consentCard).toBeVisible();
    await expect(consentCard).toContainText('https://api.example.com');
    await expect(host.locator('iframe.frame')).toHaveCount(0);

    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();
    await consentCard.getByRole('button', { name: /^(Always allow this version|Zawsze zezwalaj tej wersji)$/ }).click();

    // No manual event: the real server's settle notification makes cr-mcp-app retry the gate.
    const { view } = await waitForFrames(page);
    await expect.poll(() => view.evaluate(() => /** @type {any} */ (window).__view.init?.protocolVersion)).toBe('2026-01-26');
    expect(await view.evaluate(() => document.title)).toBe('e2e view v2');
    expect(await liveCards()).toEqual([]);
  } finally {
    await putAllowlist(page.request, originalAllowlist);
    await unseedWidgets([widgetId]);
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(path.join(E2E_DATA_DIR, 'chat-media', chat.id), { recursive: true, force: true });
  }
});

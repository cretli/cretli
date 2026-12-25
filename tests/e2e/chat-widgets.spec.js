import { fillHumanLogin } from '../../extensions/cretli-chrome/human-login.js';
import { describePage } from '../../lib/browser/handoff.js';
import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { E2E_DATA_DIR, addWidgetRows, removeWidgetRows } from './widget-store-seed.js';
import { hashPackageFiles } from '../../lib/chat-widgets/custom/package.js';
import { buildScopedPanelPath } from './spa-route-helpers.js';
import {
  cretliCsrfHeaders,
  createChatViaApi,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
} from './chat-e2e-helpers.js';

const WIDGET_ID = 'widget-e2e-1';
// The marker shares one markdown paragraph (`breaks: true`) with text before and after it:
// both lines must survive and the widget must not end up nested inside <p>.
const TEXT_BEFORE = 'Widget intro line';
const TEXT_AFTER = 'Widget outro line';
const MARKER_TEXT = `${TEXT_BEFORE}\ncretli-widget id=${WIDGET_ID}\n${TEXT_AFTER}`;

test('external action buttons settle dismissed and completed cards', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, {
    title: 'external-action-widget-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
  });
  const ids = ['external-dismiss-e2e', 'external-check-e2e'];
  const items = new Map(ids.map((id) => [id, {
    id, chatId: chat.id, type: 'external_action', state: 'live', createdBy: 'server', createdAt: new Date().toISOString(),
    props: { server_id: 'mcp-e2e', server_name: 'Example', source_tool: 'open_action', title: id,
      url: 'https://example.test/action', origin: 'https://example.test', status_tool: 'action_status' },
  }]));
  await page.route(/\/api\/chat-widgets\/external-(?:dismiss|check)-e2e(?:\?|\/)/, async (route) => {
    const url = new URL(route.request().url());
    const id = ids.find((candidate) => url.pathname.includes(candidate));
    const item = items.get(id);
    if (route.request().method() === 'GET') return route.fulfill({ json: { item } });
    const decision = url.pathname.endsWith('/dismiss') ? 'dismissed' : 'completed';
    item.state = 'done';
    item.resolution = { decision, summary: item.props.title, decidedAt: new Date().toISOString() };
    return route.fulfill({ json: { ok: true, completed: decision === 'completed', dismissed: decision === 'dismissed', item } });
  });
  try {
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ids.map((id) => `cretli-widget id=${id}`).join('\n') }] } };
    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: await cretliCsrfHeaders(page.request),
      data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);
    const cards = page.locator('.chat-tab-pane.active cr-chat-widget');
    await expect(cards).toHaveCount(2);
    const dismissCard = cards.nth(0);
    const checkCard = cards.nth(1);
    await expect(dismissCard.locator('cr-external-action-widget')).toBeVisible();
    await expect(dismissCard.locator('cr-bar-button')).toHaveCount(3);
    await dismissCard.locator('cr-external-action-widget cr-bar-button').nth(2).click();
    await expect(dismissCard.locator('article.card')).toHaveAttribute('data-state', 'done');
    await expect(dismissCard.locator('[data-widget-result]')).toHaveAttribute('data-decision', 'dismissed');
    await checkCard.locator('cr-external-action-widget cr-bar-button').nth(1).click();
    await expect(checkCard.locator('article.card')).toHaveAttribute('data-state', 'done');
    await expect(checkCard.locator('[data-widget-result]')).toHaveAttribute('data-decision', 'completed');
  } finally {
    await deleteChatViaApi(page.request, chat.id);
  }
});

/**
 * Opens the chat from the sidebar. The same chat can be listed under several workspace groups
 * (the e2e data dir may register the checkout more than once), so the first visible row is used.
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
 * @param {import('@playwright/test').Page} page
 * @param {import('@playwright/test').Locator} widget
 */
async function expectWidgetWithSurroundingText(page, widget) {
  await expect(widget).toHaveCount(1);
  await expect(widget.getByText(/debug.*widget-e2e-1/i)).toBeVisible();
  // done state is visibly distinct
  await expect(widget.getByRole('status')).toBeVisible();
  const pane = page.locator('.chat-tab-pane.active');
  await expect(pane.getByText(TEXT_BEFORE, { exact: true })).toBeVisible();
  await expect(pane.getByText(TEXT_AFTER, { exact: true })).toBeVisible();
  expect(await widget.evaluate((el) => el.closest('p') === null)).toBe(true);
  expect(await widget.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
}

/** The assistant event exactly as a harness broadcasts it inside an `sdkEvent` frame. */
function assistantMarkerEvent() {
  return { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: MARKER_TEXT }] } };
}

/**
 * Two phases against the real app:
 * 1. Live: the chat is open and selected; an `sdkEvent` frame is pushed on the chat's own
 *    `/ws-agent-sdk` socket (the real stream path, proxied through `page.routeWebSocket`) and the
 *    widget must appear without any reload. The frame continues the server's room-event sequence
 *    (`eventStreamId` + next `roomEventSeq`) so the client's replay guards accept it as live.
 * 2. Persisted: the same marker is written through the real history endpoint, the page reloads and
 *    the widget is re-rendered from history.
 * Only the widget instance read (GET /api/chat-widgets/:id) is stubbed, because instances are
 * created by the widget_show tool, which needs a live agent run.
 */
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`chat widget marker renders live and after reload at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await ensureMockNewChatEnvironment(page);
    const chat = await createChatViaApi(page.request, { title: `widgets-e2e-${viewport.width}`, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
    const sessionParam = `session=${encodeURIComponent(chat.cursorSessionId || '')}`;
    /** @type {{ client: any, streamId: string, lastSeq: number } | null} */
    let chatSocket = null;

    await page.routeWebSocket(/\/ws-agent-sdk/, (client) => {
      const server = client.connectToServer();
      const entry = { client, streamId: '', lastSeq: 0 };
      if (client.url().includes(sessionParam)) chatSocket = entry;
      // Manual forwarding: once onMessage is set the route no longer auto-forwards.
      server.onMessage((message) => {
        try {
          const text = typeof message === 'string' ? message : message.toString('utf8');
          const parsed = JSON.parse(text);
          const frames = parsed?.type === 'replayBatch' && Array.isArray(parsed.events) ? parsed.events : [parsed];
          for (const frame of frames) {
            if (typeof frame?.eventStreamId === 'string' && frame.eventStreamId) entry.streamId = frame.eventStreamId;
            const seq = Number(frame?.roomEventSeq);
            if (Number.isSafeInteger(seq) && seq > entry.lastSeq) entry.lastSeq = seq;
          }
        } catch (_) {
          // Non-JSON frames are forwarded untouched.
        }
        client.send(message);
      });
    });

    try {
      await page.route(`**/api/chat-widgets/${WIDGET_ID}?*`, (route) => route.fulfill({
        json: { item: { id: WIDGET_ID, chatId: chat.id, type: 'debug', state: 'done', props: {}, createdAt: new Date().toISOString() } },
      }));

      // Phase 1: live event into the already-open chat (no reload after this point).
      await page.reload({ waitUntil: 'domcontentloaded' });
      await openChat(page, chat.id);
      const widget = page.locator('.chat-tab-pane.active cr-chat-widget');
      await expect.poll(() => chatSocket !== null, { timeout: 30_000 }).toBe(true);
      await expect(widget).toHaveCount(0);
      // Let the open handshake and history replay settle so the frame is not buffered as hydration.
      await page.waitForTimeout(1_500);

      const socket = /** @type {{ client: any, streamId: string, lastSeq: number }} */ (/** @type {unknown} */ (chatSocket));
      socket.client.send(JSON.stringify({
        type: 'sdkEvent',
        event: assistantMarkerEvent(),
        ...(socket.streamId ? { eventStreamId: socket.streamId, roomEventSeq: socket.lastSeq + 1 } : {}),
      }));

      await expectWidgetWithSurroundingText(page, widget);

      // Phase 2: persist through the real history endpoint and re-render after reload.
      const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
        headers: await cretliCsrfHeaders(page.request),
        data: {
          cursorSessionId: chat.cursorSessionId || '',
          events: [{ rec: { kind: 'sdk', event: assistantMarkerEvent(), createdAt: new Date().toISOString() } }],
        },
      });
      expect(post.ok()).toBeTruthy();

      await page.reload({ waitUntil: 'domcontentloaded' });
      await openChat(page, chat.id);
      await expectWidgetWithSurroundingText(page, widget);
    } finally {
      await deleteChatViaApi(page.request, chat.id);
    }
  });
}

/**
 * Todo widget against the real Todo API and the real chat socket:
 * - an assistant `cretli-ref todo=` line renders a live card (two lines: two cards of one todo);
 * - a status PATCH made outside the page reaches the card through a `todosChanged` frame on the
 *   chat's own socket, without a reload (the server emits that frame for review and takeover
 *   changes; the frame is pushed here the way the server sends it);
 * - a same-tab write (the second card's "Move to later", the same PATCH the Todo panel sends)
 *   refreshes the first card;
 * - Approve plan is a human click that sends the Todo panel's PATCH and flips the card.
 */
for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`todo widget card is live and approves the plan at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await ensureMockNewChatEnvironment(page);
    const headers = await cretliCsrfHeaders(page.request);
    // A private workspace folder: the e2e data dir may register the checkout under several
    // workspaces, and a shared todo home refuses writes (todo_home_shared).
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-widget-todo-'));
    expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
    const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
    const workspace = all.workspaces.find((/** @type {any} */ row) => row.folders?.some((/** @type {any} */ folder) => folder.resolvedPath === root));
    const folder = workspace.folders.find((/** @type {any} */ row) => row.resolvedPath === root);
    const query = `?workspaceFolder=${encodeURIComponent(root)}`;
    const todoIds = [];
    for (const title of [`Widget todo ${viewport.width}`, `Widget sibling ${viewport.width}`]) {
      const created = await page.request.post(`/api/todos${query}`, { headers, data: { title, status: 'idea' } });
      expect(created.ok(), await created.text()).toBeTruthy();
      todoIds.push(String((await created.json()).item.id));
    }
    const [todoId, siblingId] = todoIds;
    const planned = await page.request.patch(`/api/todos/${todoId}${query}`, { headers, data: { plan: { markdown: '1. Draft step' } } });
    expect(planned.ok()).toBeTruthy();
    const chat = await createChatViaApi(page.request, { title: `widgets-todo-e2e-${viewport.width}`, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: root });
    const sessionParam = `session=${encodeURIComponent(chat.cursorSessionId || '')}`;
    /** @type {any} */
    let chatSocket = null;
    await page.routeWebSocket(/\/ws-agent-sdk/, (client) => {
      const server = client.connectToServer();
      if (client.url().includes(sessionParam)) chatSocket = client;
      server.onMessage((message) => client.send(message));
    });
    try {
      const text = `Here they are:\ncretli-ref todo=${todoId}\ncretli-ref todo=${todoId}\ncretli-ref todo=${siblingId}`;
      const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } };
      const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
        headers,
        data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
      });
      expect(post.ok()).toBeTruthy();

      await page.goto(buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'chat'));
      await openChat(page, chat.id);
      // The sidebar may stay open as an overlay over the chat; close it before clicking card actions.
      const closeSidebar = page.locator('#sidebar-close-btn');
      if (await closeSidebar.isVisible()) await closeSidebar.click();
      const cards = page.locator(`.chat-tab-pane.active cr-todo-widget .todo-card[data-todo-id="${todoId}"]`);
      await expect(cards).toHaveCount(2, { timeout: 30_000 });
      const [card, twin] = [cards.nth(0), cards.nth(1)];
      await expect(card).toContainText(`Widget todo ${viewport.width}`);
      await expect(card).toHaveAttribute('data-todo-status', 'idea');
      await expect(card).toHaveAttribute('data-todo-plan', 'draft');
      const widgets = page.locator('.chat-tab-pane.active cr-chat-widget');
      await expect(widgets).toHaveCount(3);
      for (const widget of await widgets.all()) {
        expect(await widget.evaluate((el) => el.closest('p') === null)).toBe(true);
        expect(await widget.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      await expect.poll(() => chatSocket !== null, { timeout: 30_000 }).toBe(true);
      await page.evaluate(() => { /** @type {any} */ (window).__todoWidgetNoReload = 1; });

      // External change + the server's todosChanged frame on the chat socket: no reload.
      const external = await page.request.patch(`/api/todos/${siblingId}${query}`, { headers, data: { status: 'ready' } });
      expect(external.ok()).toBeTruthy();
      chatSocket.send(JSON.stringify({ type: 'todosChanged', reason: 'review', workspaceFolder: root, todoId: siblingId }));
      const sibling = page.locator(`.chat-tab-pane.active cr-todo-widget .todo-card[data-todo-id="${siblingId}"]`);
      await expect(sibling).toHaveAttribute('data-todo-status', 'ready', { timeout: 15_000 });

      // Same-tab write from one card refreshes the other card of the same todo.
      await twin.locator('[data-action="more"]').click();
      const menu = page.locator('cr-dropdown-menu:not([hidden])');
      await expect(menu).toBeVisible();
      await menu.locator('[data-value="defer"]').click();
      await expect(menu).toBeHidden();
      await expect(card).toHaveAttribute('data-todo-status', 'deferred', { timeout: 15_000 });
      await expect(twin).toHaveAttribute('data-todo-status', 'deferred');

      // Show plan loads the full plan text.
      await card.locator('cr-bar-button[data-action="plan"]').click();
      await expect(card.locator('.plan ol > li')).toHaveText('Draft step');

      // The plan changes underneath while it is open: the text is re-read with a notice, so the
      // approval below carries the revision of the text actually on screen.
      const rewritten = await page.request.patch(`/api/todos/${todoId}${query}`, { headers, data: { plan: { markdown: '1. Rewritten step' } } });
      expect(rewritten.ok()).toBeTruthy();
      chatSocket.send(JSON.stringify({ type: 'todosChanged', reason: 'review', workspaceFolder: root, todoId }));
      await expect(card.locator('[data-plan-changed]')).toBeVisible({ timeout: 15_000 });
      await expect(card.locator('.plan ol > li')).toHaveText('Rewritten step');

      // Approve plan: the human click sends the Todo panel's PATCH; the card flips to approved.
      // A deferred card offers approval in More, outside the primary actions.
      await card.locator('[data-action="more"]').click();
      await page.locator('cr-dropdown-menu:not([hidden])').locator('[data-value="approve"]').click();
      await expect(card).toHaveAttribute('data-todo-plan', 'approved', { timeout: 15_000 });
      await expect(card.locator('[data-action="approve"]')).toHaveCount(0);
      const detail = await page.request.get(`/api/todos/${todoId}${query}`);
      expect(String((await detail.json()).item?.plan?.approvedAt || '')).not.toBe('');
      expect(await page.evaluate(() => /** @type {any} */ (window).__todoWidgetNoReload)).toBe(1);

      // A deleted todo turns into a not-found card instead of an error.
      const removed = await page.request.delete(`/api/todos/${siblingId}${query}`, { headers });
      expect(removed.ok()).toBeTruthy();
      chatSocket.send(JSON.stringify({ type: 'todosChanged', reason: 'review', workspaceFolder: root, todoId: siblingId }));
      await expect(page.locator(`.chat-tab-pane.active cr-todo-widget [data-todo-state="missing"][data-todo-ref="${siblingId}"]`)).toBeVisible({ timeout: 15_000 });
      await page.screenshot({ path: test.info().outputPath(`todo-widget-${viewport.width}.png`), fullPage: false });
    } finally {
      await deleteChatViaApi(page.request, chat.id);
      for (const id of todoIds) await page.request.delete(`/api/todos/${id}${query}`, { headers: await cretliCsrfHeaders(page.request) });
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}

/**
 * Registers a private temporary workspace folder (the e2e data dir may register the checkout under
 * several workspaces, and a shared todo home refuses decision and todo writes) and creates a chat in it.
 * @param {import('@playwright/test').Page} page
 * @param {string} prefix
 */
async function privateWorkspaceChat(page, prefix) {
  const headers = await cretliCsrfHeaders(page.request);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
  const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
  const workspace = all.workspaces.find((/** @type {any} */ row) => row.folders?.some((/** @type {any} */ folder) => folder.resolvedPath === root));
  const folder = workspace.folders.find((/** @type {any} */ row) => row.resolvedPath === root);
  const chat = await createChatViaApi(page.request, { title: `${prefix}chat`, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: root });
  return { headers, root, workspace, folder, chat, query: `?workspaceFolder=${encodeURIComponent(root)}` };
}

/**
 * Writes one `cretli-widget id=` marker into the chat history and stubs the instance read, like the
 * first spec: instances are created by the widget_show tool, which needs a live agent run.
 * @param {import('@playwright/test').Page} page
 * @param {{ chat: any, headers: Record<string, string> }} ctx
 * @param {Record<string, any>} item
 * @returns {Promise<{ reads: number }>}
 */
async function showWidgetInstance(page, { chat, headers }, item) {
  const counter = { reads: 0 };
  await page.route(`**/api/chat-widgets/${item.id}?*`, (route) => {
    counter.reads += 1;
    return route.fulfill({ json: { item: { chatId: chat.id, state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool', ...item } } });
  });
  const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Widget:\ncretli-widget id=${item.id}` }] } };
  const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
    headers,
    data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
  });
  expect(post.ok()).toBeTruthy();
  return counter;
}

/** @param {import('@playwright/test').Page} page */
async function closeSidebarOverlay(page) {
  const closeSidebar = page.locator('#sidebar-close-btn');
  if (await closeSidebar.isVisible()) await closeSidebar.click();
}

/**
 * `app` widget against the real Apps API: a registry app in a private workspace is started and
 * stopped by clicks in the widget (the same `POST /api/apps/:id/start|stop` as the Apps panel,
 * scoped by the chat id). Showing the widget does not start the app.
 */
test('app widget starts and stops a test app by click', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-app-');
  const port = 42000 + Math.floor(Math.random() * 2000);
  const appId = 'e2e-widget-web';
  const server = `require('http').createServer((q, s) => s.end('ok')).listen(${port}, '127.0.0.1')`;
  const added = await page.request.post(`/api/apps${ctx.query}`, {
    headers: ctx.headers,
    data: { app: { id: appId, name: 'E2E widget web', start: { command: process.execPath, args: ['-e', server] }, ports: [{ port, bind: '127.0.0.1' }], exposure: 'local' } },
  });
  expect(added.ok(), await added.text()).toBeTruthy();
  const statusOf = async () => {
    const body = await (await page.request.get(`/api/apps/status${ctx.query}&refresh=1`)).json();
    return String(body.apps?.find((/** @type {any} */ row) => row.id === appId)?.status || '');
  };
  try {
    await showWidgetInstance(page, ctx, { id: 'widget-e2e-app', type: 'app', props: { app_id: appId } });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const card = page.locator('.chat-tab-pane.active cr-app-widget .app-card');
    await expect(card).toHaveAttribute('data-app-status', 'stopped', { timeout: 30_000 });
    expect(await statusOf()).toBe('stopped');

    await card.locator('cr-bar-button[data-action="start"]').click();
    await expect(card).toHaveAttribute('data-app-status', 'running', { timeout: 30_000 });
    await expect(card.locator(`[data-port="${port}"][data-listening="true"]`)).toBeVisible({ timeout: 30_000 });
    await expect(card.locator(`a[href="http://127.0.0.1:${port}"]`)).toBeVisible();
    expect(await statusOf()).toBe('running');

    await card.locator('cr-bar-button[data-action="stop"]').click();
    await expect(card).toHaveAttribute('data-app-status', 'stopped', { timeout: 30_000 });
    expect(await statusOf()).toBe('stopped');
    await expect(card.locator('cr-bar-button[data-action="start"]')).toBeVisible();
    await page.screenshot({ path: test.info().outputPath('app-widget.png'), fullPage: false });
  } finally {
    await page.request.post(`/api/apps/${appId}/stop${ctx.query}`, { headers: ctx.headers }).catch(() => {});
    await page.request.delete(`/api/apps/${appId}${ctx.query}`, { headers: ctx.headers }).catch(() => {});
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/**
 * Test app of the embed spec: a page at `/widget` with a form, a relative script (`app.js`, so the
 * proxy CSP must allow the instance path) and a `tools/call` sent over the MCP Apps bridge, whose
 * refusal the page writes into `#tool`.
 * @param {number} port
 */
function embedAppSource(port) {
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>calc</title></head><body>
<form id="f"><label>Value <input id="v" name="v" autocomplete="off"></label></form>
<output id="out">typed:</output><div id="tool">pending</div><div id="mod">pending</div><div id="get">pending</div><div id="post">pending</div>
<script src="app.js"></script><script type="module" src="app-module.js"></script></body></html>`;
  // The frame has an opaque origin: the module script, the fetch reads and the JSON POST (with its
  // preflight) are all cross-origin to it. The app sends no CORS headers; the proxy supplies them.
  const moduleScript = `import { answer } from './answer.js';
document.getElementById('mod').textContent = 'module ' + answer;
fetch('./api').then(function (r) { return r.json(); }).then(function (j) { document.getElementById('get').textContent = 'get ' + j.value; }).catch(function (e) { document.getElementById('get').textContent = 'get failed ' + e; });
fetch('./api', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ n: 20 }) }).then(function (r) { return r.json(); }).then(function (j) { document.getElementById('post').textContent = 'post ' + j.doubled; }).catch(function (e) { document.getElementById('post').textContent = 'post failed ' + e; });`;
  const script = `var v=document.getElementById('v');var out=document.getElementById('out');
v.addEventListener('input',function(){out.textContent='typed: '+v.value;});
window.addEventListener('message',function(e){var m=e.data;if(m&&m.id===7){document.getElementById('tool').textContent=m.error?'refused '+m.error.code:'allowed';}});
window.parent.postMessage({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'calc_run',arguments:{}}},'*');`;
  return `const http = require('http');
const page = ${JSON.stringify(page)};
const script = ${JSON.stringify(script)};
const moduleScript = ${JSON.stringify(moduleScript)};
http.createServer((req, res) => {
  if (req.url === '/app-module.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(moduleScript); }
  if (req.url === '/answer.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end('export const answer = 42;'); }
  if (req.url === '/api' && req.method === 'GET') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ value: 7 })); }
  if (req.url === '/api' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ doubled: Number(JSON.parse(body).n) * 2 })); });
    return undefined;
  }
  if (req.url === '/widget') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
  if (req.url === '/app.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(script); }
  res.writeHead(404); res.end('nope');
}).listen(${port}, '127.0.0.1');
`;
}

/**
 * `app` widget with `view: "embed"` against the real server: the registry app declares `widget`,
 * the widget instance is seeded into the real widget store (it is created by `widget_show`, which
 * needs a live agent run), and the trust gate, the session token, the app proxy and its one-time
 * launch are all real. Showing the widget does not start the app; the human's Start click does,
 * then the app page renders in the sandboxed frame and typing into its form works.
 */
test('app widget embed shows a registry app in a sandboxed frame; Start starts the stopped app', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-embed-');
  const port = 44000 + Math.floor(Math.random() * 2000);
  const appId = 'e2e-widget-embed';
  const widgetId = `widget-e2e-embed-${Date.now()}`;
  const serverFile = path.join(ctx.root, 'embed-app.cjs');
  await fs.writeFile(serverFile, embedAppSource(port));
  const added = await page.request.post(`/api/apps${ctx.query}`, {
    headers: ctx.headers,
    data: { app: {
      id: appId, name: 'E2E embed app', start: { command: process.execPath, args: [serverFile] },
      ports: [{ port, bind: '127.0.0.1', role: 'http' }], exposure: 'local',
      widget: { port, path: '/widget', title: 'E2E calculator', height: 260 },
    } },
  });
  expect(added.ok(), await added.text()).toBeTruthy();
  const statusOf = async () => {
    const body = await (await page.request.get(`/api/apps/status${ctx.query}&refresh=1`)).json();
    return String(body.apps?.find((/** @type {any} */ row) => row.id === appId)?.status || '');
  };
  await addWidgetRows([{
    id: widgetId, chatId: ctx.chat.id, type: 'app', props: { app_id: appId, view: 'embed' },
    state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool',
  }]);
  try {
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Embedded app:\ncretli-widget id=${widgetId}` }] } };
    const post = await page.request.post(`/api/chats/${encodeURIComponent(ctx.chat.id)}/history`, {
      headers: ctx.headers,
      data: { cursorSessionId: ctx.chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(post.ok()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);

    // Stopped: state + Start, no frame, and showing the widget did not start the app.
    const card = page.locator('.chat-tab-pane.active cr-app-widget .app-card');
    await expect(card).toHaveAttribute('data-app-embed', 'stopped', { timeout: 30_000 });
    await expect(card.locator('iframe')).toHaveCount(0);
    expect(await statusOf()).toBe('stopped');

    // The human click starts it through the Apps API; the frame appears once the port listens.
    await card.locator('cr-bar-button[data-action="start"]').click();
    await expect(card).toHaveAttribute('data-app-embed', 'running', { timeout: 45_000 });
    expect(await statusOf()).toBe('running');
    const frameEl = card.locator('cr-app-embed iframe[data-app-embed-frame]');
    await expect(frameEl).toHaveAttribute('sandbox', 'allow-scripts allow-forms', { timeout: 30_000 });
    await expect(frameEl).toHaveAttribute('title', 'E2E calculator');
    expect(String(await frameEl.getAttribute('src'))).toMatch(/^\/widget-proxy\/[A-Za-z0-9_-]{43}\/widget\?cretli_widget_launch=/);

    // Interaction inside the frame: the relative script runs and typing updates the page.
    const frame = page.frameLocator('.chat-tab-pane.active cr-app-embed iframe[data-app-embed-frame]');
    await frame.locator('#v').fill('42');
    await expect(frame.locator('#out')).toHaveText('typed: 42');
    // Cross-origin from the opaque-origin frame: module script, JSON read and JSON POST (preflight).
    await expect(frame.locator('#mod')).toHaveText('module 42');
    await expect(frame.locator('#get')).toHaveText('get 7');
    await expect(frame.locator('#post')).toHaveText('post 40');
    // The bridge refuses tools/call from an app (-32001 NOT_ALLOWED).
    await expect(frame.locator('#tool')).toHaveText('refused -32001');
    // The frame is an opaque origin: it cannot reach Cretli storage.
    const frameHandle = await frameEl.elementHandle();
    const contentFrame = await frameHandle?.contentFrame();
    expect(await contentFrame?.evaluate(() => { try { return String(window.localStorage.length); } catch { return 'blocked'; } })).toBe('blocked');
    await page.screenshot({ path: test.info().outputPath('app-widget-embed.png'), fullPage: false });
  } finally {
    await page.request.post(`/api/apps/${appId}/stop${ctx.query}`, { headers: ctx.headers }).catch(() => {});
    await page.request.delete(`/api/apps/${appId}${ctx.query}`, { headers: ctx.headers }).catch(() => {});
    await removeWidgetRows([widgetId]);
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/** Example package of docs/chat-widgets.md: todos in status `ready` with an Open button. */
const TODO_READY_PACKAGE = Object.freeze({
  'widget.json': JSON.stringify({
    id: 'e2e-todo-ready', title: 'Ready todos', description: 'Todos in status ready with an Open button.',
    entry: 'index.html', height: 260, permissions: { tools: ['todo_list'] },
  }, null, 2),
  'index.html': `<!doctype html>
<html><head><meta charset="utf-8"><link rel="stylesheet" href="style.css"></head>
<body><h1>Ready todos</h1><ul id="list"><li>Loading...</li></ul><script src="main.js"></script></body></html>`,
  'style.css': 'body{font:14px system-ui;margin:8px}li{display:flex;gap:8px;align-items:center}',
  'main.js': `let nextId = 1;
const pending = new Map();
window.addEventListener('message', (event) => {
  const msg = event.data;
  if (event.source !== window.parent || !msg || msg.jsonrpc !== '2.0' || !pending.has(msg.id)) return;
  const { resolve, reject } = pending.get(msg.id);
  pending.delete(msg.id);
  if (msg.error) reject(msg.error); else resolve(msg.result);
});
function request(method, params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  });
}
async function load() {
  const list = document.getElementById('list');
  try {
    const result = await request('tools/call', { name: 'todo_list', arguments: { status: 'ready', fields: ['id', 'title', 'status'] } });
    const items = (result.structuredContent && result.structuredContent.items) || [];
    list.replaceChildren(...items.map((todo) => {
      const li = document.createElement('li');
      const title = document.createElement('span');
      title.textContent = todo.title;
      const open = document.createElement('button');
      open.textContent = 'Open';
      open.dataset.todoId = todo.id;
      // Inserted into the chat composer (never sent automatically): the agent loads the todo.
      open.addEventListener('click', () => request('ui/message', { role: 'user', content: [{ type: 'text', text: 'cretli-ref todo=' + todo.id }] }));
      li.append(title, open);
      return li;
    }));
    if (!items.length) list.textContent = 'No ready todos';
  } catch (error) {
    list.textContent = 'Error ' + (error && error.code);
  }
}
load();`,
});

/**
 * Custom widget package against the real server: the package sits in `.cretli/widgets/<id>/` of a
 * private workspace, the instance is seeded into the real widget store (`widget_show` needs a live
 * agent run), and the trust gate, the real `widget_trust` card, the human's answer, the approved
 * snapshot, the widget proxy and the tool gate are all real. The frame lists the workspace's
 * `ready` todos through `todo_list` over the bridge, and Open inserts a todo reference.
 */
test('custom widget package: consent card, render from the snapshot, todo_list through the bridge', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-custom-');
  const widgetId = `widget-e2e-custom-${Date.now()}`;
  const pkgDir = path.join(ctx.root, '.cretli', 'widgets', 'e2e-todo-ready');
  await fs.mkdir(pkgDir, { recursive: true });
  for (const [name, content] of Object.entries(TODO_READY_PACKAGE)) await fs.writeFile(path.join(pkgDir, name), content);
  const ready = await page.request.post(`/api/todos${ctx.query}`, { headers: ctx.headers, data: { title: 'E2E ready todo', status: 'ready' } });
  expect(ready.ok(), await ready.text()).toBeTruthy();
  const readyId = String((await ready.json()).item.id);
  expect((await page.request.post(`/api/todos${ctx.query}`, { headers: ctx.headers, data: { title: 'E2E idea todo', status: 'idea' } })).ok()).toBeTruthy();
  await addWidgetRows([{
    id: widgetId, chatId: ctx.chat.id, type: 'custom:e2e-todo-ready', props: {}, state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool',
  }]);
  const liveCards = async () => {
    const res = await page.request.get(`/api/chat-widgets?chatId=${encodeURIComponent(ctx.chat.id)}`);
    return /** @type {any[]} */ ((await res.json()).items || []).filter((row) => row.type === 'consent' && row.state === 'live');
  };
  try {
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Your widget:\ncretli-widget id=${widgetId}` }] } };
    const post = await page.request.post(`/api/chats/${encodeURIComponent(ctx.chat.id)}/history`, {
      headers: ctx.headers,
      data: { cursorSessionId: ctx.chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(post.ok()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);

    // Nothing is framed before the human's consent; the real trust card is in the chat.
    const host = page.locator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="${widgetId}"] cr-custom-widget`);
    await expect(host.locator('[data-custom-widget-phase="blocked"]')).toBeVisible({ timeout: 30_000 });
    await expect(host.locator('iframe')).toHaveCount(0);
    await expect.poll(async () => (await liveCards()).length, { timeout: 30_000 }).toBe(1);
    const [card] = await liveCards();
    expect(card.props.kind).toBe('widget_trust');
    expect(card.consent.notice).toBe('custom_package');
    expect(card.consent.tools).toEqual(['todo_list']);
    const consentCard = page.locator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="${card.id}"] [data-consent-widget]`);
    await expect(consentCard).toBeVisible({ timeout: 30_000 });
    await expect(consentCard.locator('[data-consent-trust-tools]')).toContainText('todo_list');
    await consentCard.getByRole('button', { name: /^(Always allow this version|Zawsze zezwalaj na tę wersję)$/ }).click();

    // The settle notification makes the host ask the gate again; the frame comes from the snapshot.
    const frameEl = host.locator('iframe[data-custom-widget-frame]');
    await expect(frameEl).toHaveAttribute('sandbox', 'allow-scripts allow-forms', { timeout: 30_000 });
    expect(String(await frameEl.getAttribute('src'))).toMatch(/^\/widget-proxy\/[A-Za-z0-9_-]{43}\/index\.html\?cretli_widget_launch=/);
    // The snapshot of THIS package's hash (not just any hash directory) holds the approved bytes.
    const packageHash = hashPackageFiles(Object.entries(TODO_READY_PACKAGE).map(([name, content]) => ({ path: name, bytes: Buffer.from(content) })));
    const snapshotDir = path.join(E2E_DATA_DIR, 'chat-widgets', 'approved', packageHash, 'files');
    expect((await fs.readFile(path.join(snapshotDir, 'index.html'), 'utf8'))).toBe(TODO_READY_PACKAGE['index.html']);
    expect((await fs.readdir(snapshotDir)).sort()).toEqual(Object.keys(TODO_READY_PACKAGE).sort());
    const frame = page.frameLocator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="${widgetId}"] iframe[data-custom-widget-frame]`);
    await expect(frame.locator('#list li')).toHaveCount(1, { timeout: 30_000 });
    await expect(frame.locator('#list')).toContainText('E2E ready todo');
    await expect(frame.locator('#list')).not.toContainText('E2E idea todo');
    // Open inserts a todo reference into the composer; nothing is sent.
    await frame.locator(`button[data-todo-id="${readyId}"]`).click();
    await expect.poll(() => page.evaluate(() => /** @type {any} */ (document.querySelector('.chat-tab-pane.active'))?._sendBar?.input?.value || '')).toContain(`cretli-ref todo=${readyId}`);
    // Opaque origin: no Cretli storage.
    const contentFrame = await (await frameEl.elementHandle())?.contentFrame();
    expect(await contentFrame?.evaluate(() => { try { return String(window.localStorage.length); } catch { return 'blocked'; } })).toBe('blocked');
    await page.screenshot({ path: test.info().outputPath('custom-widget.png'), fullPage: false });
  } finally {
    await removeWidgetRows([widgetId]);
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/**
 * The leaf-9 test app with `widget.permissions.tools: ["todo_list"]`: its first `tools/call` gets
 * `consent_required` and a real trust card (app backend warning); after the human allows it,
 * `todo_list` runs through the bridge. Changing `widget.permissions` asks again.
 * @param {number} port
 */
function toolsAppSource(port) {
  const page = `<!doctype html><html><head><meta charset="utf-8"><title>tools</title></head><body>
<button id="retry">Retry</button><div id="tool">pending</div><script src="app.js"></script></body></html>`;
  const script = `var next = 1;
function call() {
  var id = next++;
  function onMessage(e) {
    var m = e.data;
    if (!m || m.id !== id) return;
    window.removeEventListener('message', onMessage);
    var items = m.result && m.result.structuredContent && m.result.structuredContent.items || [];
    document.getElementById('tool').textContent = m.error ? 'refused ' + m.error.code : 'ok ' + items.map(function (t) { return t.title; }).join('|');
  }
  window.addEventListener('message', onMessage);
  window.parent.postMessage({ jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: 'todo_list', arguments: { status: 'ready' } } }, '*');
}
document.getElementById('retry').addEventListener('click', call);
call();`;
  return `const http = require('http');
const page = ${JSON.stringify(page)};
const script = ${JSON.stringify(script)};
http.createServer((req, res) => {
  if (req.url === '/widget') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
  if (req.url === '/app.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); return res.end(script); }
  res.writeHead(404); res.end('nope');
}).listen(${port}, '127.0.0.1');
`;
}

test('app widget with permissions.tools calls todo_list through the bridge after consent', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-apptools-');
  const port = 46000 + Math.floor(Math.random() * 2000);
  const appId = 'e2e-widget-tools';
  const widgetId = `widget-e2e-apptools-${Date.now()}`;
  const serverFile = path.join(ctx.root, 'tools-app.cjs');
  await fs.writeFile(serverFile, toolsAppSource(port));
  const added = await page.request.post(`/api/apps${ctx.query}`, {
    headers: ctx.headers,
    data: { app: {
      id: appId, name: 'E2E tools app', start: { command: process.execPath, args: [serverFile] },
      ports: [{ port, bind: '127.0.0.1', role: 'http' }], exposure: 'local',
      widget: { port, path: '/widget', title: 'E2E tools', height: 200, permissions: { tools: ['todo_list'] } },
    } },
  });
  expect(added.ok(), await added.text()).toBeTruthy();
  expect((await page.request.post(`/api/todos${ctx.query}`, { headers: ctx.headers, data: { title: 'App ready todo', status: 'ready' } })).ok()).toBeTruthy();
  await addWidgetRows([{
    id: widgetId, chatId: ctx.chat.id, type: 'app', props: { app_id: appId, view: 'embed' }, state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool',
  }]);
  const liveCards = async () => {
    const res = await page.request.get(`/api/chat-widgets?chatId=${encodeURIComponent(ctx.chat.id)}`);
    return /** @type {any[]} */ ((await res.json()).items || []).filter((row) => row.type === 'consent' && row.state === 'live');
  };
  /** Answers the one live trust card with "Always allow this version" by a human click. */
  const allowCard = async () => {
    await expect.poll(async () => (await liveCards()).length, { timeout: 30_000 }).toBe(1);
    const [card] = await liveCards();
    expect(card.consent.notice).toBe('app_backend');
    expect(card.consent.tools).toEqual(['todo_list']);
    const consentCard = page.locator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="${card.id}"] [data-consent-widget]`);
    await expect(consentCard.locator('[data-consent-trust-notice="app_backend"]')).toBeVisible({ timeout: 30_000 });
    await consentCard.getByRole('button', { name: /^(Always allow this version|Zawsze zezwalaj na tę wersję)$/ }).click();
    await expect.poll(async () => (await liveCards()).length, { timeout: 30_000 }).toBe(0);
  };
  try {
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `App:\ncretli-widget id=${widgetId}` }] } };
    expect((await page.request.post(`/api/chats/${encodeURIComponent(ctx.chat.id)}/history`, {
      headers: ctx.headers,
      data: { cursorSessionId: ctx.chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    })).ok()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const card = page.locator('.chat-tab-pane.active cr-app-widget .app-card');
    await expect(card).toHaveAttribute('data-app-embed', 'stopped', { timeout: 30_000 });
    await card.locator('cr-bar-button[data-action="start"]').click();
    await expect(card).toHaveAttribute('data-app-embed', 'running', { timeout: 45_000 });
    const frame = page.frameLocator('.chat-tab-pane.active cr-app-embed iframe[data-app-embed-frame]');

    // 1. No consent yet: the call is refused (-32004) and a trust card opens.
    await expect(frame.locator('#tool')).toHaveText('refused -32004', { timeout: 30_000 });
    await allowCard();
    // 2. After consent todo_list runs through the bridge.
    await frame.locator('#retry').click();
    await expect(frame.locator('#tool')).toHaveText('ok App ready todo', { timeout: 30_000 });

    // 3. The widget entry changes (an agent adds a tool): the next call needs a new consent.
    const appsFile = path.join(ctx.root, '.cretli', 'apps.json');
    const apps = JSON.parse(await fs.readFile(appsFile, 'utf8'));
    apps.apps.find((/** @type {any} */ row) => row.id === appId).widget.permissions.tools.push('todo_create');
    await fs.writeFile(appsFile, JSON.stringify(apps, null, 2));
    await frame.locator('#retry').click();
    await expect(frame.locator('#tool')).toHaveText('refused -32004', { timeout: 30_000 });
    await allowCard();
    await frame.locator('#retry').click();
    await expect(frame.locator('#tool')).toHaveText('ok App ready todo', { timeout: 30_000 });
    await page.screenshot({ path: test.info().outputPath('app-widget-tools.png'), fullPage: false });
  } finally {
    await page.request.post(`/api/apps/${appId}/stop${ctx.query}`, { headers: ctx.headers }).catch(() => {});
    await page.request.delete(`/api/apps/${appId}${ctx.query}`, { headers: ctx.headers }).catch(() => {});
    await removeWidgetRows([widgetId]);
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/**
 * `decision` widget against the real decision store: a `decision_request` card of the chat is
 * resolved by a human click in the widget (the shared card renderer and options component, and the
 * same `POST /api/decisions/:id` as the Decisions panel), the widget turns to `done` with the
 * chosen option and who resolved it, asks for the instance again (the server then settles the
 * stored instance, covered by tests/chat-widget-decision.test.js), and the Decisions panel shows
 * the same resolution in the same done line.
 */
test('decision widget resolves a card and shows done; the Decisions panel shows the same answer', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-decision-');
  const created = await page.request.post(`/api/decisions/request${ctx.query}`, {
    headers: ctx.headers,
    data: {
      chatId: ctx.chat.id, title: 'E2E widget decision', idempotencyKey: `e2e-widget-${Date.now()}`, kind: 'question',
      options: [{ id: 'keep', label: 'Keep port', effect: 'Nothing changes' }, { id: 'move', label: 'Move port', effect: 'Restart on another port' }],
      recommended: 'keep', why: 'Least disruptive',
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const decisionId = String((await created.json()).decision.id);
  try {
    const counter = await showWidgetInstance(page, ctx, { id: 'widget-e2e-decision', type: 'decision', props: { decision_id: decisionId } });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const widget = page.locator('.chat-tab-pane.active cr-decision-widget');
    const card = widget.locator(`.card[data-card-id="${decisionId}"]`);
    await expect(card).toHaveAttribute('data-decision-status', 'pending', { timeout: 30_000 });
    // Shared options component: recommended option primary with its label, effect under the label,
    // "Another answer…" collapsed until opened, one column on a phone width.
    const keep = card.locator('button[data-option-id="keep"]');
    await expect(keep).toHaveClass(/primary/);
    await expect(keep.locator('[data-recommended-badge]')).toBeVisible();
    await expect(keep).toContainText('Nothing changes');
    await expect(card.locator('button[data-option-id="move"]')).toHaveClass(/secondary/);
    await expect(card.locator('button[data-option-id="move"] [data-recommended-badge]')).toHaveCount(0);
    const other = card.locator('[data-decision-other]');
    await expect(other.locator('cr-bar-textarea')).toBeHidden();
    await other.locator('[slot="heading"]').click();
    await expect(other.locator('cr-bar-textarea')).toBeVisible();
    const [keepBox, moveBox] = [await keep.boundingBox(), await card.locator('button[data-option-id="move"]').boundingBox()];
    expect(moveBox && keepBox && moveBox.y > keepBox.y).toBeTruthy();
    expect(await page.locator('.chat-tab-pane.active cr-chat-widget').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const readsBefore = counter.reads;

    // The answer waits in the shared undo window, then goes out as the human resolve request.
    await card.locator('button[data-option-id="move"]').click();
    await expect(card.locator('[data-decision-outcome]')).toContainText('Move port', { timeout: 20_000 });
    await expect(card.locator('[data-decision-outcome]')).toHaveAttribute('data-resolver', 'human');
    await expect(widget.locator('[data-decision-state="done"]')).toBeVisible();
    await expect(card).toHaveAttribute('data-decision-status', 'decided');
    await expect(card.locator('button[data-option-id]')).toHaveCount(0);
    await expect.poll(() => counter.reads, { timeout: 10_000 }).toBeGreaterThan(readsBefore);
    const stored = await (await page.request.get(`/api/decisions/${decisionId}${ctx.query}`)).json();
    expect(stored.decision.status).toBe('decided');
    expect(stored.decision.optionId).toBe('move');

    // The Decisions panel shows the same resolution (answered card and history entry).
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'decisions'));
    const stack = page.locator('cr-decision-stack');
    const answered = stack.locator(`.card[data-card-id="${decisionId}"][data-decision-status="decided"]`);
    await expect(answered).toBeVisible({ timeout: 30_000 });
    await expect(answered.locator('[data-decision-outcome]')).toContainText('Move port');
    await expect(answered.locator('[data-decision-outcome]')).toHaveAttribute('data-resolver', 'human');
    await expect(stack).toContainText('E2E widget decision — move');
    await page.screenshot({ path: test.info().outputPath('decision-widget.png'), fullPage: false });
  } finally {
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/** The same card inline and in the dialog: an answer or undo in one place shows at once in the other. */
test('an answer in the decision dialog shows at once on the inline card and can be undone from both', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-decision-sync-');
  const created = await page.request.post(`/api/decisions/request${ctx.query}`, {
    headers: ctx.headers,
    data: {
      chatId: ctx.chat.id, title: 'E2E shared decision', idempotencyKey: `e2e-shared-${Date.now()}`, kind: 'question',
      options: [{ id: 'keep', label: 'Keep port', effect: 'Nothing changes' }, { id: 'move', label: 'Move port', effect: 'Restart on another port' }],
      recommended: 'keep', why: 'Least disruptive',
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  const decisionId = String((await created.json()).decision.id);
  try {
    await showWidgetInstance(page, ctx, { id: 'widget-e2e-shared', type: 'decision', props: { decision_id: decisionId } });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const inline = page.locator(`.chat-tab-pane.active cr-decision-widget .card[data-card-id="${decisionId}"]`);
    await expect(inline).toHaveAttribute('data-decision-status', 'pending');
    const dialog = page.locator('.chat-decision-dialog');
    const move = dialog.locator('button[data-option-id="move"]');
    const countdown = inline.locator('cr-countdown-bar');
    // The pinned row is hidden while its inline card is in view, so it is clicked without scrolling.
    const answerInDialog = async () => {
      await page.locator(`.chat-tab-pane.active .chat-decision-banner[data-decision-id="${decisionId}"] cr-bar-button`).dispatchEvent('click');
      await move.click();
    };

    // Undo on the inline card: the hidden dialog goes away with it.
    await answerInDialog();
    await expect(countdown).toContainText('Move port', { timeout: 1000 });
    await expect(inline.locator('button[data-option-id]')).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('shared-countdown.png') });
    await countdown.locator('[part="action"]').click();
    await expect(inline.locator('button[data-option-id="move"]')).toBeVisible();
    await expect(dialog).toHaveCount(0);

    // Undo in the toast: the dialog comes back with the options.
    await answerInDialog();
    await expect(countdown).toBeVisible({ timeout: 1000 });
    await page.locator('.cr-pwa-update-banner__action').click();
    await expect(move).toBeVisible();
    await expect(countdown).toHaveCount(0);

    // Left alone, the answer goes out once and both places are done.
    await move.click();
    await expect(inline.locator('[data-decision-outcome]')).toContainText('Move port', { timeout: 15_000 });
    await expect(dialog).toHaveCount(0);
    const stored = await (await page.request.get(`/api/decisions/${decisionId}${ctx.query}`)).json();
    expect(stored.decision.optionId).toBe('move');
  } finally {
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/**
 * `secret_request` card (native, no iframe): masked field with autocomplete off, Replace only when
 * the target exists, the value goes once to the side channel `POST /api/chat-widgets/:id/secret`
 * with the card's one-time token, the field is cleared, and the settled card shows only the
 * confirmation with the fingerprint. The instance and the side channel are stubbed like the other
 * widget specs (the `secret_request` tool needs a live agent run); the real write, mode 600 and the
 * "no artefact holds the value" regression are covered by tests/chat-widget-secret*.test.js.
 */
test('secret_request widget sends the value through the side channel and shows only the fingerprint', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-secret-');
  const secretValue = `e2e-secret-${Date.now()}`;
  const widgetId = 'widget-e2e-secret';
  const token = 'a'.repeat(64);
  /** @type {Record<string, any>} */
  let item = {
    id: widgetId, chatId: ctx.chat.id, type: 'secret_request', state: 'live', createdAt: new Date().toISOString(), createdBy: 'server',
    props: { name: 'e2e-token', label: 'Paste the E2E token' },
    secret: { token, expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(), exists: true },
  };
  /** @type {any[]} */
  const posts = [];
  try {
    await page.route(`**/api/chat-widgets/${widgetId}?*`, (route) => route.fulfill({ json: { item } }));
    await page.route(`**/api/chat-widgets/${widgetId}/secret`, (route) => {
      const body = route.request().postDataJSON();
      posts.push(body);
      item = {
        ...item, state: 'done', secret: undefined,
        resolution: { decision: 'stored', summary: `e2e-token · ${secretValue.length} chars · sha256:0123abcd`, decidedAt: new Date().toISOString() },
      };
      return route.fulfill({ json: { ok: true, stored: true, name: 'e2e-token', length: secretValue.length, fingerprint: '0123abcd' } });
    });
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Secret:\ncretli-widget id=${widgetId}` }] } };
    const history = await page.request.post(`/api/chats/${encodeURIComponent(ctx.chat.id)}/history`, {
      headers: ctx.headers,
      data: { cursorSessionId: ctx.chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(history.ok()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const widget = page.locator('.chat-tab-pane.active cr-secret-request-widget');
    await expect(widget.locator('[data-secret-state="live"]')).toBeVisible({ timeout: 30_000 });
    await expect(widget).toContainText('Paste the E2E token');
    await expect(widget).toContainText('data/secrets/e2e-token');
    const input = widget.locator('cr-bar-input[data-secret-input] input');
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toHaveAttribute('autocomplete', 'off');
    expect(await page.locator('.chat-tab-pane.active cr-chat-widget iframe').count()).toBe(0);
    await input.fill(secretValue);
    await widget.locator('cr-checkbox[data-secret-replace]').click();
    await widget.locator('cr-bar-button[data-secret-save]').click();
    await expect.poll(() => posts.length).toBe(1);
    expect(posts[0]).toEqual({ token, chatId: ctx.chat.id, action: 'store', value: secretValue, replace: true });
    const result = page.locator('.chat-tab-pane.active cr-chat-widget [data-widget-result]');
    await expect(result).toContainText('0123abcd', { timeout: 20_000 });
    await expect(result).toHaveAttribute('data-decision', 'stored');
    // The value is nowhere in the page any more: not in the field, not in the confirmation.
    const pageText = await page.evaluate(() => {
      const collect = (/** @type {Node} */ root) => {
        let text = '';
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        for (let node = walker.currentNode; node; node = walker.nextNode()) {
          if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
          const el = /** @type {any} */ (node);
          if (typeof el.value === 'string') text += el.value;
          if (el.shadowRoot) text += collect(el.shadowRoot);
        }
        return text;
      };
      return collect(document.body);
    });
    expect(pageText.includes(secretValue)).toBe(false);
    await page.screenshot({ path: test.info().outputPath('secret-widget.png'), fullPage: false });
  } finally {
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

/**
 * Real path end to end, nothing stubbed: the agent-side `secret_request` tool (run through the
 * e2e-only hook `CRETLI_TEST_SECRET_REQUEST_HOOK=1`, see lib/chat-widgets/secret-route.js, because a
 * live agent run is not available here) opens the card through the server history record, the human
 * types the value, the real side channel writes `data/secrets/<name>` with mode 600, the tool result
 * is only `{ stored, name, length, fingerprint }`, and the chat shows the fingerprint confirmation only.
 */
test('agent secret_request writes the file through the widget; the chat shows only the fingerprint', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-widget-secret-real-');
  const name = `e2e-real-${Date.now()}`;
  const secretValue = `e2e-real-secret-${Math.random().toString(36).slice(2)}-${Date.now()}`;
  const dataDir = process.env.CHAT_E2E_DATA_DIR || path.resolve('.tmp/e2e-data');
  const target = path.join(dataDir, 'secrets', name);
  const callTool = async (/** @type {number} */ waitMs) => {
    const response = await page.request.post('/api/test/chat-widgets/secret-request', {
      headers: ctx.headers,
      data: { chatId: ctx.chat.id, workspaceFolder: ctx.root, name, label: 'Paste the real E2E token', wait_ms: waitMs },
    });
    return response;
  };
  try {
    const first = await callTool(0);
    test.skip(first.status() === 404, 'e2e server runs without CRETLI_TEST_SECRET_REQUEST_HOOK=1 (reused server?)');
    expect(first.ok(), await first.text()).toBeTruthy();
    expect((await first.json()).result.structuredContent).toMatchObject({ stored: false, name, state: 'pending' });

    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const widget = page.locator('.chat-tab-pane.active cr-secret-request-widget');
    await expect(widget.locator('[data-secret-state="live"]')).toBeVisible({ timeout: 30_000 });
    await expect(widget).toContainText('Paste the real E2E token');
    const input = widget.locator('cr-bar-input[data-secret-input] input');
    await expect(input).toHaveAttribute('type', 'password');
    // The target does not exist yet, so no Replace checkbox is offered.
    await expect(widget.locator('cr-checkbox[data-secret-replace]')).toHaveCount(0);
    await input.fill(secretValue);
    await widget.locator('cr-bar-button[data-secret-save]').click();

    const result = page.locator('.chat-tab-pane.active cr-chat-widget [data-widget-result]');
    await expect(result).toHaveAttribute('data-decision', 'stored', { timeout: 20_000 });
    const fileValue = await fs.readFile(target, 'utf8');
    expect(fileValue).toBe(secretValue);
    if (process.platform !== 'win32') expect((await fs.stat(target)).mode & 0o777).toBe(0o600);

    // The agent's next call returns the outcome: the summary only, never the value.
    const second = await callTool(5_000);
    expect(second.ok()).toBeTruthy();
    const toolResult = (await second.json()).result;
    expect(toolResult.structuredContent).toEqual({ stored: true, name, length: secretValue.length, fingerprint: expect.stringMatching(/^[0-9a-f]{8}$/) });
    await expect(result).toContainText(toolResult.structuredContent.fingerprint);
    expect(JSON.stringify(toolResult).includes(secretValue)).toBe(false);

    // Neither the chat history nor the page holds the value.
    const history = await page.request.get(`/api/chats/${encodeURIComponent(ctx.chat.id)}/history`);
    expect(history.ok()).toBeTruthy();
    expect((await history.text()).includes(secretValue)).toBe(false);
    const pageHtml = await page.evaluate(() => {
      const collect = (/** @type {Node} */ root) => {
        let text = '';
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
        for (let node = walker.currentNode; node; node = walker.nextNode()) {
          if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
          const el = /** @type {any} */ (node);
          if (typeof el.value === 'string') text += el.value;
          if (el.shadowRoot) text += collect(el.shadowRoot);
        }
        return text;
      };
      return collect(document.body);
    });
    expect(pageHtml.includes(secretValue)).toBe(false);
  } finally {
    await fs.rm(target, { force: true });
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});


for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
  test(`todo widget review and floating menu across projects at ${viewport.width}px`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await ensureMockNewChatEnvironment(page);
    const source = await privateWorkspaceChat(page, 'widget-review-source-');
    const active = await privateWorkspaceChat(page, 'widget-review-active-');
    const todoId = 'aaaaaaaa-0000-4000-8000-000000000099';
    const row = { id: todoId, title: 'Plan for review', status: 'idea', track: 'standard',
      sourceHarness: 'opencode', plan: { markdown: '1. Verify the plan.' }, updatedAt: new Date().toISOString() };
    const entry = { state: 'found', ref: todoId, id: todoId, items: [row], crossWorkspace: true,
      workspaceFolder: source.root, workspaceFile: source.workspace.workspaceFile || source.workspace.id,
      workspaceId: source.workspace.workspaceFile || source.workspace.id, workspaceName: 'Other project' };
    const moves = [];
    page.on('request', (request) => { if (request.url().includes('/move')) moves.push(request.url()); });
    await page.route('**/api/chat-widgets/todo-resolve?*', (route) => route.fulfill({ json: { ok: true, entries: [entry] } }));
    await page.route(`**/api/todos/${todoId}?*`, (route) => route.fulfill({ json: { ok: true, item: row } }));
    await page.route(`**/api/todos/${todoId}/workflow-state?*`, (route) => route.fulfill({ json: { ok: true, workflow: null } }));
    await page.route(`**/api/todos/${todoId}/start-agent*`, (route) => route.fulfill({ status: 400,
      json: { ok: false, code: 'TEST_REJECTED', error: 'Test request rejected' } }));
    try {
      await showWidgetInstance(page, active, { id: `widget-review-${viewport.width}`, type: 'todo', props: { todo_ids: [todoId], mode: 'card' } });
      await page.goto(buildScopedPanelPath(active.workspace.workspaceKey, active.folder.folderKey, 'chat'), { waitUntil: 'domcontentloaded' });
      await openChat(page, active.chat.id);
      const closeSidebar = page.locator('#sidebar-close-btn');
      if (await closeSidebar.isVisible()) await closeSidebar.click();
      const card = page.locator(`.chat-tab-pane.active cr-todo-widget .todo-card[data-todo-id="${todoId}"]`);
      const review = card.locator('[data-action="reviewPlan"]');
      await expect(review).toBeVisible();
      const more = card.locator('[data-action="more"]');
      await more.scrollIntoViewIfNeeded();
      const before = await more.boundingBox();
      await more.click();
      const menu = page.locator('cr-dropdown-menu:not([hidden])');
      await expect(menu).toBeVisible();
      const after = await more.boundingBox();
      expect(after).toEqual(before);
      const bounds = await menu.boundingBox();
      expect(bounds.x).toBeGreaterThanOrEqual(0);
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(viewport.width);
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(viewport.height);
      await page.keyboard.press('End');
      await expect(menu.getByRole('menuitem').last()).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(more).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(menu).toBeVisible();
      await expect(menu.getByRole('menuitem').first()).toBeFocused();
      await card.locator('[data-action="plan"]').click();
      await expect(menu).toBeHidden();
      await expect(card.locator('.plan')).toContainText('Verify the plan');

      await review.click();
      const modal = page.locator('#chat-new-modal');
      await expect(modal).toBeVisible();
      const cooperation = modal.locator('#chat-new-plan-reviewer-mode');
      await cooperation.getByRole('button').click();
      const cooperationMenu = page.locator('.cr-bar-select-modal:not([hidden])');
      await expect(cooperationMenu).toBeVisible();
      await cooperationMenu.getByRole('option', { name: 'Exchange (one peer round)', exact: true }).click();
      await expect(cooperation).toHaveAttribute('value', 'exchange');
      await cooperation.getByRole('button').press('Tab');
      await expect(modal.locator('#chat-new-cancel').getByRole('button')).toBeFocused();
      await page.keyboard.press('Shift+Tab');
      await expect(cooperation.getByRole('button')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(cooperationMenu.getByRole('option').first()).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(cooperationMenu).toBeHidden();
      await expect(modal).toBeVisible();
      await expect(cooperation.getByRole('button')).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(cooperationMenu.getByRole('option').first()).toBeFocused();
      await page.keyboard.press('End');
      await page.keyboard.press('Enter');
      await expect(cooperation).toHaveAttribute('value', 'collaborative');
      await expect(cooperationMenu).toBeHidden();
      const started = page.waitForRequest((request) => request.method() === 'POST' && request.url().includes(`/api/todos/${todoId}/start-agent`));
      await modal.locator('#chat-new-create').click();
      const payload = (await started).postDataJSON();
      expect(payload.workspaceFolder).toBe(source.root);
      expect(payload.workspaceFile).toBe(entry.workspaceFile);
      expect(payload.mode).toBe('refine');
      expect(payload.cooperationMode).toBe('collaborative');
      expect(moves).toEqual([]);
      await expect(card.getByRole('alert')).toBeVisible();
      await expect(card).toHaveAttribute('data-todo-plan', 'draft');
    } finally {
      await deleteChatViaApi(page.request, source.chat.id);
      await deleteChatViaApi(page.request, active.chat.id);
      await fs.rm(source.root, { recursive: true, force: true });
      await fs.rm(active.root, { recursive: true, force: true });
    }
  });
}

test('expired Play cards renew once or append a draft after restart on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-expired-play-');
  const { chat } = ctx;
  const posts = [];
  await page.route('**/api/devices/android/play/consents/**', route => {
    posts.push([new URL(route.request().url()).pathname, route.request().postDataJSON()]);
    return route.fulfill({ json: { ok: true, state: 'pending' } });
  });
  try {
    const ids = ['expired-play-available', 'expired-play-missing'];
    await page.route(/\/api\/chat-widgets\/expired-play-/, route => {
      const id = new URL(route.request().url()).pathname.split('/').pop();
      return route.fulfill({ json: { item: {
        id, chatId: chat.id, type: 'consent', state: 'expired', renewalStatus: id === ids[0] ? 'available' : 'missing',
        props: { kind: 'play_release', consent_id: 'example-request' },
        resolution: { decision: 'timeout', summary: 'submit — com.example.app — versionCode 12 — internal' },
      } } });
    });
    const text = ids.map(id => `cretli-widget id=${id}`).join('\n');
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } };
    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: ctx.headers,
      data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const pane = page.locator('.chat-tab-pane.active');
    const cards = pane.locator('cr-chat-widget');
    await expect(cards).toHaveCount(2);
    await cards.first().getByRole('button', { name: /Ponów prośbę|Request again/ }).click();
    await expect(cards.first().locator('[data-widget-result] cr-bar-button')).toHaveCount(0);
    expect(posts).toEqual([['/api/devices/android/play/consents/example-request/renew', { chatId: chat.id }]]);
    const input = pane.locator('.send-keys-input').first();
    await input.fill('Existing draft');
    await cards.last().getByRole('button', { name: /Przygotuj wiadomość|Draft message/ }).click();
    await expect(input).toHaveValue(/^Existing draft\n.*expired-play-missing.*versionCode 12/);
    await expect(input).toBeFocused();
    expect(posts).toHaveLength(1);
    expect(await cards.last().evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

test('two recent decisions share a batch and show inert titles during reload', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-pair-');
  const ids = ['pair-first', 'pair-second'];
  const gate = Promise.withResolvers();
  try {
    const rows = [];
    for (const id of ids) {
      const result = await page.request.post(`/api/decisions/request${ctx.query}`, {
        headers: ctx.headers, data: {
          chatId: ctx.chat.id, kind: 'question', title: id, idempotencyKey: id,
          options: [{ id: 'keep', label: 'Keep', effect: 'No change' }, { id: 'stop', label: 'Stop', effect: 'Stop task' }],
          recommended: 'keep', why: 'Test',
        },
      });
      expect(result.ok(), await result.text()).toBeTruthy();
      rows.push({ id, chatId: ctx.chat.id, state: 'live', type: 'decision', createdBy: 'tool',
        createdAt: new Date().toISOString(), props: { decision_id: (await result.json()).decision.id } });
    }
    await addWidgetRows(rows);
    const events = Array.from({ length: 60 }, (_, i) => {
      const rec = i >= 58
        ? { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: ids[i - 58] }) }
        : { kind: 'sdk', event: { type: i % 2 ? 'assistant' : 'user', message: {
          role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: 'Message ' + i }],
        } } };
      return { rec: { ...rec, createdAt: new Date(Date.now() - 60000 + i * 1000).toISOString() } };
    });
    const post = await page.request.post(`/api/chats/${ctx.chat.id}/history`, {
      headers: ctx.headers, data: { cursorSessionId: ctx.chat.cursorSessionId || '', events },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    const reads = [];
    const counts = { history: 0, quickReplies: 0, batch: 0 };
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname;
      if (req.method() === 'GET' && path === `/api/chats/${ctx.chat.id}/history`) counts.history++;
      if (req.method() === 'GET' && path === `/api/chats/${ctx.chat.id}/quick-replies`) counts.quickReplies++;
      if (path === '/api/chat-widgets/batch/read') counts.batch++;
      if (/\/chat-widgets\/(batch\/read|pair-.*)$/.test(path)) reads.push(path);
    });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, ctx.chat.id);
    await closeSidebarOverlay(page);
    const cards = page.locator('.chat-tab-pane.active cr-chat-widget');
    await expect(cards.locator('[data-option-id="keep"]')).toHaveCount(2, { timeout: 8000 });
    expect(reads).toEqual(['/api/chat-widgets/batch/read']);
    test.info().annotations.push({ type: 'open-requests', description: JSON.stringify(counts) });
    counts.history = counts.quickReplies = counts.batch = 0;
    await page.route('**/api/chat-widgets/**', async (route) => { await gate.promise; await route.continue(); });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(cards.locator('[data-widget-preview]')).toHaveText(ids, { timeout: 8000 });
    const first = await page.evaluate(() => performance.getEntriesByName('cretli:chat.history.firstFrame').at(-1)?.duration);
    test.info().annotations.push({ type: 'history-frame-ms', description: String(first) });
    await expect(cards.locator('[data-option-id]')).toHaveCount(0);
    gate.resolve();
    await expect(cards.locator('[data-option-id="keep"]')).toHaveCount(2);
    test.info().annotations.push({ type: 'reload-requests', description: JSON.stringify(counts) });
    expect(counts.batch).toBe(1);
    await expect.poll(() => page.evaluate(() => window.__cretliPerf?.chatTimings
      .find(row => row.name === 'chat.history.firstFrame')?.count || 0)).toBeGreaterThan(0);
  } finally {
    gate.resolve();
    await removeWidgetRows(ids);
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

test('mobile Play consent keeps its heading and a pinned shortcut after scrolling past', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'widget-play-banner-');
  const { chat } = ctx;
  const item = { id: 'play-banner-example', chatId: chat.id, type: 'consent', state: 'live',
    props: { kind: 'play_release', consent_id: 'example-request' },
    consent: { action: 'submit', packageName: 'com.example.' + 'a'.repeat(80), hash: '0'.repeat(64),
      notes: [{ language: 'en', text: 'Release notes. '.repeat(220) }] } };
  try {
    await page.route('**/api/chat-widgets/play-banner-example*', route => route.fulfill({ json: { item } }));
    await page.route('**/api/chat-widgets?*view=actions', route => route.fulfill({ json: { items: [{ id: item.id, type: item.type, state: item.state }] } }));
    const rec = { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: item.id }) };
    const post = await page.request.post(`/api/chats/${chat.id}/history`, {
      headers: ctx.headers, data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const mount = page.locator('.chat-tab-pane.active .sdk-rich-chat-mount');
    const heading = mount.locator('cr-consent-widget .head');
    await expect(heading).toContainText('Google Play');
    const card = mount.locator('cr-consent-widget');
    await expect(card.locator('[data-play-countdown]')).toHaveCount(0);
    await card.evaluate(el => {
      el.item = { ...el.item, consent: { ...el.item.consent, action: 'prepare', track: 'internal', autoAt: Date.now() + 5000 } };
    });
    const meter = card.locator('[data-play-countdown]');
    await expect(meter).toBeVisible();
    const initial = await meter.evaluate(el => el.value);
    await expect.poll(() => meter.evaluate(el => el.value)).toBeLessThan(initial);
    await expect(meter).toHaveCount(0, { timeout: 7500 });
    await mount.evaluate(el => {
      el.querySelector('.sdk-rich-stream').style.paddingBottom = '150vh';
      el.scrollTop = 180;
    });
    await expect.poll(() => heading.evaluate(el => el.getBoundingClientRect().top)
      .then(async y => Math.abs(y - (await mount.boundingBox()).y))).toBeLessThan(12);
    expect(await mount.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await mount.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const shortcut = mount.locator('.chat-pinned-stack [data-pending-actions-bar]');
    await expect(shortcut).toContainText('Google Play');
    // The shortcut answers in a dialog; the history stays where it was.
    const position = () => mount.evaluate(el => [el.scrollTop, el.scrollHeight]);
    const top = await position();
    // A Playwright click first scrolls the sticky bar into view, which moves the history by itself.
    await shortcut.locator('[data-open]').evaluate(el => el.click());
    const dialog = page.locator('.consent-dialog');
    await expect(dialog.locator('[data-option-id="approve"]')).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    expect(await position()).toEqual(top);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

for (const lang of ['pl', 'en']) {
test(`long Play consent waits out the desktop lock and is approved in a dialog on a phone (${lang})`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript((value) => localStorage.setItem('cretli-lang', value), lang);
  await ensureMockNewChatEnvironment(page);
  const { en } = await import('../../app_front/i18n/en.js');
  const { pl } = await import('../../app_front/i18n/pl.js');
  const text = { en, pl }[lang];
  const ctx = await privateWorkspaceChat(page, 'widget-play-lock-');
  const { chat } = ctx;
  const item = { id: 'play-lock-example', chatId: chat.id, type: 'consent', state: 'live',
    props: { kind: 'play_release', consent_id: 'lock-request' },
    consent: { action: 'prepare', packageName: 'com.example.app', versionName: '1.5.1', versionCode: 48, track: 'internal', folder: '/projects/my-app',
      notes: ['pl-PL', 'en-US'].map((language) => ({ language, text: 'Release notes. '.repeat(60) })) } };
  const free = { ok: true, active: false, lock: 'inactive', consent: null };
  const held = { ok: true, active: true, lock: 'active', consent: { id: 'x', chatId: 'another-chat', level: 'control', paused: false, ending: false, remainingMs: 60000, actionsLeft: 5 } };
  let desktop = free;
  // The first click is refused before the page has noticed the lock.
  let refuse = true;
  const answers = [];
  try {
    await page.route('**/api/desktop/agent/state*', route => route.fulfill({ json: desktop }));
    await page.route('**/api/desktop/agent/pause', route => { desktop = free; return route.fulfill({ json: free }); });
    await page.route('**/api/devices/android/play/consents/*', route => {
      if (refuse) {
        desktop = held;
        return route.fulfill({ status: 423, json: { ok: false, error: 'desktop-agent-active', code: 'desktop-agent-active', retryAfterMs: 1000 } });
      }
      answers.push(route.request().postDataJSON());
      Object.assign(item, { state: 'done', resolution: { decision: 'approve' } });
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/chat-widgets/batch/read?*', route => route.fulfill({ json: { cards: [{ item }] } }));
    await page.route('**/api/chat-widgets/play-lock-example*', route => route.fulfill({ json: { item } }));
    await page.route('**/api/chat-widgets?*view=actions', route => route.fulfill({ json: { items: item.state === 'live' ? [{ id: item.id, type: item.type, state: item.state }] : [] } }));
    const post = await page.request.post(`/api/chats/${chat.id}/history`, {
      headers: ctx.headers, data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: item.id }) } }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const inline = page.locator('.chat-tab-pane.active cr-consent-widget');
    await inline.locator('[data-action="open-dialog"]').click();
    const dialog = page.locator('.consent-dialog');
    const approve = dialog.locator('[data-option-id="approve"]');
    // The whole request is there and the buttons need no scrolling.
    for (const value of ['com.example.app', '1.5.1 (48)', '/projects/my-app', 'pl-PL', 'en-US']) await expect(dialog).toContainText(value);
    await expect(approve).toBeInViewport({ ratio: 1 });
    await expect(dialog.locator('[data-option-id="deny"]')).toBeInViewport({ ratio: 1 });
    const body = dialog.locator('.body');
    expect(await body.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(50);
    await page.screenshot({ path: testInfo.outputPath(`dialog-${lang}.png`) });

    await approve.click();
    const notice = dialog.locator('[data-desktop-lock-notice]');
    await expect(notice).toContainText(text.desktop.lockByAgent, { timeout: 3000 });
    await expect(inline.locator('[data-desktop-lock-notice]')).toHaveCount(1);
    await expect(approve).toBeDisabled();
    await expect(inline.locator('[data-option-id="approve"]')).toBeDisabled();
    await expect(dialog).not.toContainText(text.chatWidgets.consent.answerError);
    await expect(approve).toBeInViewport({ ratio: 1 });
    await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await page.screenshot({ path: testInfo.outputPath(`locked-${lang}.png`) });

    // The control ends (here: the owner pauses the agent) and the card works again by itself.
    refuse = false;
    await notice.locator('[data-action="lock-pause"]').click();
    await expect(notice).toHaveCount(0);
    await expect(dialog.locator('[role="alert"]')).toHaveCount(0);
    await expect(approve).toBeEnabled();
    await expect(inline.locator('[data-option-id="approve"]')).toBeEnabled();
    await approve.click();
    await expect(dialog).toHaveCount(0);
    expect(answers).toEqual([{ chatId: chat.id, decision: 'approve' }]);
    await expect(page.locator('.chat-tab-pane.active [data-widget-result][data-decision="approve"]')).toHaveCount(1);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});
}

for (const viewport of [{ width: 360, height: 740 }, { width: 390, height: 844 }, { width: 501, height: 1085 }]) {
test(`multiple pinned consents keep separate targets below the task and clear on resolution at ${viewport.width}px`, async ({ page }) => {
  await page.setViewportSize(viewport);
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'widget-multi-banner-');
  const { chat } = ctx;
  const items = ['alpha', 'beta'].map(name => ({
    id: 'release-' + name, type: 'consent', state: 'live', chatId: chat.id,
    props: { kind: 'play_release', consent_id: name },
    consent: { action: 'submit', packageName: 'com.example.' + name, versionCode: 42 },
  }));
  try {
    const decision = await page.request.post(`/api/decisions/request?workspaceFolder=${encodeURIComponent(ctx.root)}`, {
      headers: ctx.headers, data: { chatId: chat.id, title: 'Review changes?', kind: 'question',
        idempotencyKey: chat.id, options: [{ id: 'yes', label: 'Yes', effect: 'Review' }, { id: 'no', label: 'No', effect: 'Skip' }],
        recommended: 'yes', why: 'Check the release' },
    });
    expect(decision.ok(), await decision.text()).toBeTruthy();
    await page.route('**/api/chat-widgets/batch/read?*', route => route.fulfill({ json: { cards: items.map(item => ({ item })) } }));
    await page.route('**/api/chat-widgets/release-*', route => route.fulfill({ json: {
      item: items.find(item => route.request().url().includes(item.id)),
    } }));
    await page.route('**/api/chat-widgets?*view=actions', route => route.fulfill({ json: {
      items: items.filter(item => item.state === 'live').map(({ id, type, state }) => ({ id, type, state })),
    } }));
    await page.route('**/api/devices/android/play/consents/*', route => {
      const item = items.find(row => route.request().url().endsWith(row.props.consent_id));
      Object.assign(item, { state: 'done', resolution: { decision: route.request().postDataJSON().decision } });
      return route.fulfill({ json: { ok: true } });
    });
    const events = items.map(({ id }) => ({ rec: { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: id }) } }));
    const post = await page.request.post(`/api/chats/${chat.id}/history`, {
      headers: ctx.headers, data: { cursorSessionId: chat.cursorSessionId || '', events },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const mount = page.locator('.chat-tab-pane.active .sdk-rich-chat-mount');
    const cards = mount.locator('cr-consent-widget');
    await expect(cards).toHaveCount(2);
    await mount.evaluate(el => {
      const task = el.querySelector('.chat-todo-banner');
      task.hidden = false;
      task.querySelector('.chat-pinned-banner-title').textContent = 'TODO · Release';
      el.querySelector('.sdk-rich-stream').style.gap = '120vh';
      el.querySelector('.sdk-rich-stream').style.paddingBottom = '150vh';
      el.scrollTop = el.scrollHeight;
    });
    const rows = mount.locator('[data-pending-actions-bar] .bar');
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(1)).toContainText('com.example.beta');
    await expect(mount.locator('.chat-decision-banner')).toBeVisible();
    const [task, first, second, question] = await Promise.all([
      mount.locator('.chat-todo-banner'), rows.first(), rows.last(), mount.locator('.chat-decision-banner'),
    ].map(el => el.boundingBox()));
    expect(first.y).toBeGreaterThanOrEqual(task.y + task.height);
    expect(second.y).toBeGreaterThanOrEqual(first.y + first.height);
    expect(question.y).toBeGreaterThanOrEqual(second.y + second.height);
    expect(await mount.locator('.chat-pinned-notices').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    if (viewport.width === 390) {
      await rows.first().locator('[data-skip]').click();
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText('com.example.beta');
      const swipe = (dx, dy) => rows.first().evaluate((el, [x, y]) => {
        const point = (clientX, clientY) => new Touch({ identifier: 1, target: el, clientX, clientY });
        el.dispatchEvent(new TouchEvent('touchstart', { touches: [point(180, 100)] }));
        el.dispatchEvent(new TouchEvent('touchend', { changedTouches: [point(180 + x, 100 + y)], cancelable: true }));
      }, [dx, dy]);
      await swipe(80, 120);
      await expect(rows).toHaveCount(1);
      await swipe(-100, 4);
      await expect(rows).toHaveCount(0);
      await expect(cards).toHaveCount(2);
      await expect(mount.locator('[data-widget-result]')).toHaveCount(0);
      return;
    }
    await rows.last().locator('[data-open]').click();
    const dialog = page.locator('.consent-dialog');
    await expect(dialog).toContainText('com.example.beta');
    await dialog.locator('[data-option-id="deny"]').click();
    await expect(dialog).toHaveCount(0);
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText('com.example.alpha');
    await expect(mount.locator('[data-widget-result][data-decision="deny"]')).toHaveCount(1);
    // Another client answers the remaining offscreen request.
    Object.assign(items[0], { state: 'done', resolution: { decision: 'approve' } });
    await page.evaluate(({ chatId, id }) => window.dispatchEvent(new CustomEvent('cr-chat-widget-changed',
      { detail: { chatId, widgetId: id } })), items[0]);
    await expect(rows).toHaveCount(0);
    await expect(mount.locator('[data-widget-result][data-decision="approve"]')).toHaveCount(1);
    await expect(mount.locator('.chat-decision-banner')).toBeVisible();
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});
}

test('Android permanent access requires a second click and can be cancelled', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await ensureMockNewChatEnvironment(page);
  const answers = [];
  await page.route('**/api/devices/android/access-consents/example-request', route => {
    answers.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  const ctx = await privateWorkspaceChat(page, 'widget-android-access-');
  const { chat } = ctx;
  const item = { id: 'android-access-example', chatId: chat.id, type: 'consent', state: 'live',
    props: { kind: 'android_device_access', consent_id: 'example-request' },
    consent: { deviceLabel: 'Test phone' } };
  try {
    await page.route('**/api/chat-widgets/android-access-example*', route => route.fulfill({ json: { item } }));
    await page.route('**/api/chat-widgets?*view=actions', route => route.fulfill({ json: { items: [{ id: item.id, type: item.type, state: item.state }] } }));
    const rec = { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: item.id }) };
    const post = await page.request.post(`/api/chats/${chat.id}/history`, {
      headers: ctx.headers, data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const mount = page.locator('.chat-tab-pane.active .sdk-rich-chat-mount');
    const card = mount.locator('cr-consent-widget');
    await expect(card.locator('[data-option-id]')).toHaveCount(6);
    const permanent = card.locator('[data-option-id="permanent"]');
    await permanent.click();
    const dialog = page.locator('cr-dialog.android-lab-permanent-confirm');
    await expect(dialog).toContainText('Test phone');
    // Over the page, not inside the scrolled chat history.
    expect(await dialog.locator('.backdrop').boundingBox()).toEqual({ x: 0, y: 0, width: 360, height: 740 });
    await expect(dialog.locator('.dialog')).toBeInViewport({ ratio: 1 });
    await dialog.locator('cr-bar-button').first().click();
    await expect(dialog).toHaveCount(0);
    expect(answers).toEqual([]);
    await permanent.click();
    await dialog.locator('cr-bar-button[variant="primary"]').click();
    await expect.poll(() => answers).toEqual([{ chatId: chat.id, decision: 'permanent' }]);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

test('Google Play card blocked by an untrusted folder offers to approve and trust it', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 360, height: 900 });
  await ensureMockNewChatEnvironment(page);
  const answers = [];
  await page.route('**/api/devices/android/play/consents/example-play', route => {
    answers.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });
  const ctx = await privateWorkspaceChat(page, 'widget-play-trust-');
  const { chat } = ctx;
  const item = { id: 'play-trust-example', chatId: chat.id, type: 'consent', state: 'live',
    props: { kind: 'play_release', consent_id: 'example-play' },
    consent: { action: 'prepare', folder: '/work/my-app', buildFolder: '/work/my-app-release-1.2', packageName: 'com.example.myapp',
      versionName: '1.2', versionCode: '12', track: 'internal', notes: [], autoBlocked: 'untrusted-build-folder',
      autoBlockedFolder: '/work/my-app-release-1.2', trustOffer: [{ path: '/work/my-app', worktrees: true }] } };
  try {
    await page.route('**/api/chat-widgets/play-trust-example*', route => route.fulfill({ json: { item } }));
    await page.route('**/api/chat-widgets?*view=actions', route => route.fulfill({ json: { items: [{ id: item.id, type: item.type, state: item.state }] } }));
    const rec = { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: item.id }) };
    const post = await page.request.post(`/api/chats/${chat.id}/history`, {
      headers: ctx.headers, data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const card = page.locator('.chat-tab-pane.active .sdk-rich-chat-mount cr-consent-widget');
    await expect(card.locator('[data-option-id]')).toHaveCount(3);
    await expect(card.locator('[data-consent-play-trust-offer] .mono')).toHaveText('/work/my-app');
    await card.screenshot({ path: testInfo.outputPath('play-trust-card.png') });
    await card.locator('[data-option-id="approve_trust"]').click();
    await expect.poll(() => answers).toEqual([{ chatId: chat.id, decision: 'approve_trust' }]);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

test('API key widget separates monthly shares from general usage on a phone', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, {
    title: 'api-key-widget', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
  });
  const ids = ['usage-key-e2e'];
  const item = { id: ids[0], chatId: chat.id, type: 'usage', state: 'live', props: {}, createdBy: 'server', createdAt: new Date().toISOString() };
  await page.route('**/api/chat-widgets/usage-key-e2e**', route => route.fulfill({ json: { item } }));
  await page.route('**/api/usage/plan-limits', route => route.fulfill({ json: {
    ok: true, planLimits: [
      { harness: 'claude', rateLimitType: 'seven_day', utilization: 26, resetsAt: new Date(Date.now() + 3 * 86400000).toISOString() },
      { harness: 'codex', rateLimitType: 'five_hour', utilization: null },
      { harness: 'antigravity', rateLimitType: 'gemini:seven_day', utilization: 100, resetsAt: new Date(Date.now() + 6 * 86400000).toISOString() },
    ],
  } }));
  await page.route('**/api/usage/summary?range=7d', route => route.fulfill({ json: {
    ok: true, summary: { runs: 6223, totalUsd: 301.03, estimatedUsd: 16.50, buckets: { totalTokens: 12600000000 } },
  } }));
  await page.evaluate(() => localStorage.setItem('cretli-lang', 'pl'));
  const row = { day: '2026-03-19', model: 'example-model-with-a-long-name-for-layout', feature: 'auto-title', tokens: 100, missing: 0 };
  await page.route('**/api/usage/api-key-costs', route => route.fulfill({ json: {
    ok: true, today: row.day, rows: [
      { ...row, keyTag: 'key-example', provider: 'openai', micros: 30000 },
      { ...row, keyTag: 'key-other', provider: 'anthropic', micros: 70000 },
    ],
  } }));
  try {
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: ids.map((id) => `cretli-widget id=${id}`).join('\n') }] } };
    const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers: await cretliCsrfHeaders(page.request),
      data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(post.ok(), await post.text()).toBeTruthy();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);
    await page.setViewportSize({ width: 360, height: 800 });
    const widget = page.locator('.chat-tab-pane.active cr-usage-widget');
    await expect(widget.locator('.share').first()).toContainText('70%');
    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();
    await expect(widget.locator('.usage')).toBeHidden();
    await widget.locator('.keys summary').first().click();
    await expect(widget.locator('code').first()).toBeVisible();
    await widget.locator('details > summary').filter({ hasText: 'Zużycie i limity całego Cretli' }).click();
    await expect(widget.locator('.usage')).toBeVisible();
    await expect(widget.locator('.kpis')).toContainText('301,03');
    const bars = widget.locator('.usage .chat-context-quota-bar');
    await expect(bars.first()).toHaveAttribute('aria-valuenow', '0');
    await expect(bars.first()).toHaveAttribute('data-pace', 'behind');
    await expect(bars.last()).toHaveAttribute('data-pace', 'ahead');
    await expect(bars.first().locator('i')).toHaveCount(6);
    await expect(widget.locator('.chat-context-quota-pace').first()).toContainText('14,3%/d');
    const widths = await bars.evaluateAll(nodes => nodes.map(node => node.clientWidth));
    expect(widths).toEqual([widths[0], widths[0]]);
    expect(widths[0]).toBeGreaterThan(180);
    const unknown = widget.locator('.unavailable li');
    await expect(unknown).toBeHidden();
    await widget.locator('.unavailable summary').click();
    await expect(unknown).toBeVisible();
    expect(await widget.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
  }
});

for (const automatic of [true, false]) {
  const scenario = automatic ? 'automatic decision card' : 'shortened decision marker';
  test(`${scenario} shows one working card on mobile and after reload`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await ensureMockNewChatEnvironment(page);
    const ctx = await privateWorkspaceChat(page, 'cretli-recovery-');
    const id = 'aaaaaaaa-0000-4000-8000-0123456789ab';
    const marker = automatic ? id : id.slice(0, 25) + id.slice(29);
    try {
      const result = await page.request.post(`/api/decisions/request${ctx.query}`, {
        headers: ctx.headers, data: {
          chatId: ctx.chat.id, kind: 'question', title: 'Choose port', idempotencyKey: id,
          options: [{ id: 'keep', label: 'Keep', effect: 'No change' }, { id: 'move', label: 'Move', effect: 'Change port' }],
          recommended: 'keep', why: 'Test',
        },
      });
      expect(result.ok(), await result.text()).toBeTruthy();
      const decisionId = (await result.json()).decision.id;
      await addWidgetRows([{ id, chatId: ctx.chat.id, state: 'live', type: 'decision', createdBy: 'tool',
        createdAt: new Date().toISOString(), props: { decision_id: decisionId } }]);
      const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `cretli-widget id=${marker}` }] } };
      const rec = automatic
        ? { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId: id }) }
        : { kind: 'sdk', event };
      const post = await page.request.post(`/api/chats/${ctx.chat.id}/history`, {
        headers: ctx.headers, data: { cursorSessionId: ctx.chat.cursorSessionId || '',
          events: [{ rec: { ...rec, createdAt: new Date().toISOString() } }] },
      });
      expect(post.ok(), await post.text()).toBeTruthy();
      await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
      await openChat(page, ctx.chat.id);
      await closeSidebarOverlay(page);
      const host = page.locator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="${marker}"]`);
      const card = host.locator(`.card[data-card-id="${decisionId}"]`);
      await expect(host).toHaveCount(1);
      await expect(card).toHaveAttribute('data-decision-status', 'pending');
      await card.locator('button[data-option-id="keep"]').click();
      await expect(card).toHaveAttribute('data-decision-status', 'decided');
      await page.reload();
      await expect(card.locator('[data-decision-outcome]')).toContainText('Keep');
      await expect(host.locator('[data-action="widget-retry"]')).toHaveCount(0);
    } finally {
      await removeWidgetRows([id]);
      await deleteChatViaApi(page.request, ctx.chat.id);
      await fs.rm(ctx.root, { recursive: true, force: true });
    }
  });
}

test('browser handoff masks input, keeps the origin visible and returns control', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const chat = await createChatViaApi(page.request, {
    title: 'browser-handoff-e2e', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
  });
  const id = 'browser-handoff-e2e';
  let pageInfo = {};
  const actions = [];
  const item = { id, chatId: chat.id, type: 'browser_handoff', state: 'live', props: { browserSessionId: 's', browserTabId: 't' } };
  await page.route(/\/api\/chat-widgets\/browser-handoff-e2e/, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { item } });
    actions.push(route.request().postDataJSON());
    if (actions.length <= 2) {
      return route.fulfill({ status: 409, json: { ok: false, reason: actions.length === 1 ? 'owner' : 'busy' } });
    }
    return route.fulfill({ json: { ok: true, origin: 'https://example.com', image: 'AA==', resumed: true, filled: true, ...pageInfo } });
  });
  try {
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'cretli-widget id=' + id }] } };
    const post = await page.request.post('/api/chats/' + chat.id + '/history', {
      headers: await cretliCsrfHeaders(page.request),
      data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    });
    expect(post.ok()).toBeTruthy();
    await page.reload({ waitUntil: 'domcontentloaded' });
    await openChat(page, chat.id);
    await closeSidebarOverlay(page);
    const card = page.locator('.chat-tab-pane.active cr-browser-handoff');
    await card.locator('cr-bar-button').first().click();
    await expect(card.getByRole('alert')).toContainText(/innej sesji|another Cretli session/);
    await expect(card.locator('input, img')).toHaveCount(0);
    await card.locator('cr-bar-button').first().click();
    await expect(card.locator('bdi')).toHaveText('https://example.com');
    await expect(card.getByRole('alert')).toHaveCount(0);
    expect(actions.filter(a => a.action === 'start')).toHaveLength(3);
    const user = card.locator('[data-username] input');
    const secret = card.locator('[data-password] input[type=password]');
    await expect(user).toHaveAttribute('autocomplete', 'username');
    await expect(secret).toHaveAttribute('autocomplete', 'current-password');
    // Simulate a password manager that fills without input or change events.
    await user.evaluate(el => { el.value = 'example'; });
    await secret.evaluate(el => { el.value = 'fixture'; });
    expect(actions.some(a => a.action === 'login')).toBe(false);
    await card.locator('cr-bar-button').first().click();
    await expect(user).toHaveValue('');
    await expect(secret).toHaveValue('');
    await expect.poll(() => actions.filter(a => a.action === 'login')).toEqual([
      { action: 'login', origin: 'https://example.com', chatId: chat.id, event: { username: 'example', password: 'fixture' } },
    ]);
    const field = card.locator('[data-manual] input[type=password]');
    await field.fill('sample');
    await field.press('Enter');
    await expect(field).toHaveValue('');
    await expect.poll(() => actions.find(a => a.action === 'input')?.event.text).toBe('sample');
    pageInfo = { login: false, securityKey: true };
    await expect(card.locator('[data-username], [data-password]')).toHaveCount(0);
    await expect(card.locator('cr-alert')).toContainText(/passkey/);
    await expect(card.locator('[data-manual]')).toHaveCount(1);
    await card.locator('cr-bar-button').nth(-2).click();
    await expect(card.locator('img')).toHaveCount(0);
    expect(actions.filter(a => a.action === 'input')).toHaveLength(1);
    expect(actions.filter(a => a.action === 'finish')).toHaveLength(1);
  } finally { await deleteChatViaApi(page.request, chat.id); }
});

test('browser handoff describes a wide security key page and a login page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.setContent('<div style="width:640px"><h1>Two-Factor authentication</h1><p>Security key</p></div>');
  const wide = await page.evaluate(describePage);
  expect(wide).toMatchObject({ login: false, securityKey: true });
  expect(wide.width).toBeGreaterThanOrEqual(640);
  await page.setContent('<p>Use a passkey</p><input type="password">');
  expect(await page.evaluate(describePage)).toMatchObject({ login: true, securityKey: false, width: 390 });
  await page.setContent('<p>Enter the code</p><input type="password" style="display:none"><input name="code">');
  expect(await page.evaluate(describePage)).toMatchObject({ login: false, securityKey: false });
});

test('browser handoff fills only one same-origin login form and never submits', async ({ page }) => {
  const origin = 'https://example.com';
  await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html',
    body: '<form><input name="username"><input type="password"><button>Login</button></form>' }));
  await page.goto(origin);
  const fields = { origin, username: 'example', password: 'fixture' };
  expect(await page.evaluate(fillHumanLogin, { ...fields, origin: 'https://other.example.com' })).toBe(false);
  await expect(page.locator('input').first()).toHaveValue('');
  expect(await page.evaluate(fillHumanLogin, fields)).toBe(true);
  await expect(page.locator('[type=password]')).toHaveValue('fixture');
  await expect(page.locator('[name=username]')).toHaveValue('example');
  await page.evaluate(() => document.querySelector('form').action = 'https://other.example.com');
  expect(await page.evaluate(fillHumanLogin, fields)).toBe(false);
  await page.setContent('<input type="password"><input type="password">');
  expect(await page.evaluate(fillHumanLogin, fields)).toBe(false);
});

test('browser handoff fills a new password and its repeat field, never a password change', async ({ page }) => {
  const origin = 'https://example.com';
  await page.route(origin + '/**', route => route.fulfill({ contentType: 'text/html', body: '' }));
  await page.goto(origin);
  const fill = async (html) => {
    await page.setContent(`<form>${html}</form>`);
    const ok = await page.evaluate(fillHumanLogin, { origin, username: '', password: 'fixture' });
    return [ok, ...await page.locator('[type=password]').evaluateAll(nodes => nodes.map(node => node.value))];
  };
  const input = (attrs) => `<input type="password" ${attrs}>`;
  const fresh = 'autocomplete="new-password"';
  expect(await fill(input(fresh))).toEqual([true, 'fixture']);
  expect(await fill(input(fresh) + input(fresh))).toEqual([true, 'fixture', 'fixture']);
  expect(await fill(input('name="Passwd" aria-label="Password"') + input('name="PasswdAgain" aria-label="Confirm"')))
    .toEqual([true, 'fixture', 'fixture']);
  expect(await fill(input('autocomplete="current-password"') + input(fresh))).toEqual([false, '', '']);
  expect(await fill(input('name="old"') + input('name="confirm"'))).toEqual([false, '', '']);
  expect(await fill(input('name="a"') + input('name="b"'))).toEqual([false, '', '']);
  expect(await fill(input('name="a"') + input(fresh) + input(fresh))).toEqual([false, '', '', '']);
  // A password manager also fills the card's login field; a page without one takes only the password.
  const withLogin = { origin, username: 'example', password: 'fixture' };
  await page.setContent(`<form>${input('name="Passwd"')}${input('name="PasswdAgain"')}</form>`);
  expect(await page.evaluate(fillHumanLogin, withLogin)).toBe(true);
  await expect(page.locator('[name=Passwd]')).toHaveValue('fixture');
  await expect(page.locator('[name=PasswdAgain]')).toHaveValue('fixture');
  await page.setContent(`<form><input name="a"><input name="b">${input('')}</form>`);
  expect(await page.evaluate(fillHumanLogin, withLogin)).toBe(false);
  await expect(page.locator('[type=password]')).toHaveValue('');
  await page.setContent(`<form>${input(fresh)}</form><form>${input(fresh)}</form>`);
  expect(await page.evaluate(fillHumanLogin, { origin, username: '', password: 'fixture' })).toBe(false);
});

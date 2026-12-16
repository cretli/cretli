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
      const menu = twin.getByRole('menu');
      await expect(menu).toBeVisible();
      await twin.locator('button[data-action="defer"]').click();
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
      await card.getByRole('menu').locator('button[data-action="approve"]').click();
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
      const menu = card.getByRole('menu');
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

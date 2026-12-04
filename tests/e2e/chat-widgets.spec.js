import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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
      await twin.locator('cr-bar-button[data-action="defer"]').click();
      await expect(card).toHaveAttribute('data-todo-status', 'deferred', { timeout: 15_000 });
      await expect(twin).toHaveAttribute('data-todo-status', 'deferred');

      // Show plan loads the full plan text.
      await card.locator('cr-bar-button[data-action="plan"]').click();
      await expect(card.locator('.plan')).toContainText('1. Draft step');

      // The plan changes underneath while it is open: the text is re-read with a notice, so the
      // approval below carries the revision of the text actually on screen.
      const rewritten = await page.request.patch(`/api/todos/${todoId}${query}`, { headers, data: { plan: { markdown: '1. Rewritten step' } } });
      expect(rewritten.ok()).toBeTruthy();
      chatSocket.send(JSON.stringify({ type: 'todosChanged', reason: 'review', workspaceFolder: root, todoId }));
      await expect(card.locator('[data-plan-changed]')).toBeVisible({ timeout: 15_000 });
      await expect(card.locator('.plan')).toContainText('1. Rewritten step');

      // Approve plan: the human click sends the Todo panel's PATCH; the card flips to approved.
      await card.locator('cr-bar-button[data-action="approve"]').click();
      await expect(card).toHaveAttribute('data-todo-plan', 'approved', { timeout: 15_000 });
      await expect(card.locator('cr-bar-button[data-action="approve"]')).toHaveCount(0);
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

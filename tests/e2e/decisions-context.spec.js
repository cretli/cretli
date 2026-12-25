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

/**
 * Context widgets of a decision card (`card.context`) in the Decisions panel and the `decision` chat
 * widget: two resources of the card's workspace, a foreign one that must stay empty, and a card
 * without context.
 */

test.use({ serviceWorkers: 'block' });

/** @param {import('@playwright/test').Page} page @param {string} prefix */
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

/** A live widget instance stubbed on the client, announced by an assistant history event. */
async function showWidgetInstance(page, { chat, headers }, item) {
  await page.route(`**/api/chat-widgets/${item.id}?*`, (route) => route.fulfill({
    json: { item: { chatId: chat.id, state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool', ...item } },
  }));
  const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Widget:\ncretli-widget id=${item.id}` }] } };
  const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
    headers,
    data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
  });
  expect(post.ok()).toBeTruthy();
}

test('decision context summaries show in the panel and the chat widget without foreign content', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-context-own-');
  const foreign = await privateWorkspaceChat(page, 'cretli-context-foreign-');
  try {
    const todoResponse = await page.request.post(`/api/todos${ctx.query}`, {
      headers: ctx.headers, data: { title: 'Context todo title', body: 'First context line' },
    });
    expect(todoResponse.ok(), await todoResponse.text()).toBeTruthy();
    const todo = (await todoResponse.json()).item;

    /** @param {string} title @param {Array<{ type: string, id: string }>} [context] */
    const createCard = async (title, context) => {
      const created = await page.request.post(`/api/decisions/request${ctx.query}`, {
        headers: ctx.headers,
        data: {
          chatId: ctx.chat.id, title, idempotencyKey: `e2e-context-${title}-${Date.now()}`,
          options: [{ id: 'keep', label: 'Keep', effect: 'Nothing changes' }, { id: 'move', label: 'Move', effect: 'Moves' }],
          recommended: 'keep', why: 'Least disruptive', ...(context ? { context } : {}),
        },
      });
      expect(created.ok(), await created.text()).toBeTruthy();
      return (await created.json()).decision;
    };
    const card = await createCard('Card with context', [{ type: 'todo', id: todo.id }, { type: 'chat', id: ctx.chat.id }]);
    const leaky = await createCard('Card with foreign context', [{ type: 'chat', id: foreign.chat.id }]);
    const plain = await createCard('Card without context');

    /** @param {import('@playwright/test').Locator} view */
    const expectContext = async (view) => {
      const section = view.locator('[data-decision-context]');
      await expect(section.locator('[data-context-type="todo"]')).toContainText('Context todo title');
      await expect(section.locator('[data-context-type="todo"]')).toContainText('First context line');
      await expect(section.locator('[data-context-type="chat"]')).toContainText(ctx.chat.title);
      await expect(section.locator('a[href^="/todo?todo="]')).toHaveCount(1);
    };

    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'decisions'));
    const panel = (/** @type {string} */ id) => page.locator(`cr-decision-stack .card[data-card-id="${id}"]`);
    // The view mode may be remembered from another spec, so pick it explicitly.
    await page.locator('cr-decision-stack [data-decision-view="list"]').click();
    await expect(panel(card.id)).toBeVisible({ timeout: 30_000 });
    await expectContext(panel(card.id));
    const foreignEntry = panel(leaky.id).locator('[data-context-status="unavailable"]');
    await expect(foreignEntry).toContainText('No longer available');
    await expect(panel(leaky.id)).not.toContainText(foreign.chat.title);
    await expect(panel(plain.id).locator('[data-decision-context]')).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('decision-context-panel.png') });

    // The deck renders the same section for the card on top.
    await page.locator('cr-decision-stack [data-decision-view="deck"]').click();
    await expect(page.locator('cr-decision-deck .deck-card')).toBeVisible();
    const topId = await page.locator('cr-decision-deck .deck-card').getAttribute('data-card-id');
    await expect(page.locator('cr-decision-deck [data-decision-context]')).toHaveCount(topId === plain.id ? 0 : 1);
    await page.locator('cr-decision-stack [data-decision-view="list"]').click();

    await showWidgetInstance(page, ctx, { id: 'widget-e2e-context', type: 'decision', props: { decision_id: card.id } });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    // The fixture chat is the newest one; select it only when the route did not already open it.
    const pane = page.locator(`.chat-tab-pane.active[data-chat-id="${ctx.chat.id}"]`);
    if (!(await pane.isVisible())) {
      await ensureSidebarOpen(page);
      const item = page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${ctx.chat.id}"]`).first();
      if (await item.isVisible()) await item.click();
    }
    await expect(pane).toBeVisible();
    const widgetCard = page.locator(`.chat-tab-pane.active cr-decision-widget .card[data-card-id="${card.id}"]`);
    await expectContext(widgetCard);
    await page.screenshot({ path: test.info().outputPath('decision-context-chat.png') });
  } finally {
    for (const entry of [ctx, foreign]) {
      await deleteChatViaApi(page.request, entry.chat.id);
      await fs.rm(entry.root, { recursive: true, force: true });
    }
  }
});

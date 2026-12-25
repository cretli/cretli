import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildScopedPanelPath } from './spa-route-helpers.js';
import { cretliCsrfHeaders, createChatViaApi, deleteChatViaApi, ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

/**
 * "Drop question" at phone width with the longer Polish labels: the buttons stay inside the card, undo keeps
 * the question open, and dropping closes it as stale without an answer.
 */
test.use({ viewport: { width: 390, height: 844 }, locale: 'pl-PL' });

test('a chat question shows the drop button in the list and the deck, and is dropped from the chat card', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const headers = await cretliCsrfHeaders(page.request);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-abandon-'));
  expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
  const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
  const workspace = all.workspaces.find((/** @type {any} */ row) => row.folders?.some((/** @type {any} */ folder) => folder.resolvedPath === root));
  const folder = workspace.folders.find((/** @type {any} */ row) => row.resolvedPath === root);
  const chat = await createChatViaApi(page.request, { title: 'abandon chat', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: root });
  const query = `?workspaceFolder=${encodeURIComponent(root)}`;
  const shot = (/** @type {string} */ name) => page.screenshot({ path: test.info().outputPath(`${name}.png`) });
  try {
    const created = await page.request.post(`/api/decisions/request${query}`, {
      headers,
      data: {
        chatId: chat.id, title: 'Odczyt zamówienia z bazy', idempotencyKey: `e2e-abandon-${Date.now()}`, kind: 'question',
        options: [{ id: 'yes', label: 'Tak, jeden odczyt', effect: 'Jeden odczyt, bez zmian' }, { id: 'no', label: 'Nie', effect: 'Nic nie robię' }],
        recommended: 'yes', why: 'Lokalna baza nie ma tego zamówienia.',
      },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { decision } = await created.json();
    const stored = async () => (await (await page.request.get(`/api/decisions/${decision.id}${query}`)).json()).decision;

    await page.goto(buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'decisions'));
    const stack = page.locator('cr-decision-stack');
    for (const view of ['list', 'deck']) {
      await stack.locator(`[data-decision-view="${view}"]`).click();
      const scope = view === 'deck' ? stack.locator('cr-decision-deck') : stack.locator('[data-decision-list]');
      const abandon = scope.locator('[data-decision-abandon]');
      await expect(abandon).toBeVisible();
      await abandon.scrollIntoViewIfNeeded();
      await shot(`panel-${view}`);
    }

    const item = { id: 'widget-e2e-abandon', type: 'decision', props: { decision_id: decision.id }, chatId: chat.id, state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool' };
    await page.route(`**/api/chat-widgets/${item.id}?*`, (route) => route.fulfill({ json: { item } }));
    const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Karta:\ncretli-widget id=${item.id}` }] } };
    expect((await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
      headers, data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
    })).ok()).toBeTruthy();
    await page.goto(buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'chat'));
    await ensureSidebarOpen(page);
    await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chat.id}"]`).first().click();
    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();

    const card = page.locator(`.chat-tab-pane.active cr-decision-widget .card[data-card-id="${decision.id}"]`);
    const drop = card.locator('[data-decision-abandon]');
    await expect(drop).toBeVisible();
    await drop.scrollIntoViewIfNeeded();
    await shot('chat-card');
    const cardBox = /** @type {any} */ (await card.boundingBox());
    const dropBox = /** @type {any} */ (await drop.boundingBox());
    expect(dropBox.x).toBeGreaterThanOrEqual(cardBox.x);
    expect(dropBox.x + dropBox.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 1);

    await drop.click();
    const countdown = card.locator('cr-countdown-bar');
    await expect(countdown).toBeVisible();
    await shot('chat-countdown');
    await countdown.locator('button, cr-bar-button').filter({ hasText: 'Cofnij' }).first().click();
    await expect(drop).toBeVisible();
    expect((await stored()).status).toBe('pending');

    await drop.click();
    await expect(card).toHaveAttribute('data-decision-status', 'stale');
    await shot('chat-dropped');
    const closed = await stored();
    expect(closed.status).toBe('stale');
    expect(closed.optionId).toBeUndefined();
    expect(closed.dismissedBy.kind).toBe('human-session');
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(root, { recursive: true, force: true });
  }
});

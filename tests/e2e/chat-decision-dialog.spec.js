import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildScopedPanelPath } from './spa-route-helpers.js';
import { cretliCsrfHeaders, createChatViaApi, deleteChatViaApi, ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

test.use({ viewport: { width: 390, height: 844 }, locale: 'pl-PL' });

test('a pinned answer closes the dialog at once and is delivered in the background', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const headers = await cretliCsrfHeaders(page.request);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-dialog-'));
  expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
  const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
  const workspace = all.workspaces.find((/** @type {any} */ row) => row.folders?.some((/** @type {any} */ folder) => folder.resolvedPath === root));
  const folder = workspace.folders.find((/** @type {any} */ row) => row.resolvedPath === root);
  const chat = await createChatViaApi(page.request, { title: 'dialog chat', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: root });
  const query = `?workspaceFolder=${encodeURIComponent(root)}`;
  try {
    const created = await page.request.post(`/api/decisions/request${query}`, {
      headers,
      data: {
        chatId: chat.id, title: 'Odczyt zamówienia z bazy', idempotencyKey: `e2e-dialog-${Date.now()}`, kind: 'question',
        options: [{ id: 'yes', label: 'Tak, jeden odczyt', effect: 'Jeden odczyt, bez zmian' }, { id: 'no', label: 'Nie', effect: 'Nic nie robię' }],
        recommended: 'yes', why: 'Lokalna baza nie ma tego zamówienia.',
      },
    });
    expect(created.ok(), await created.text()).toBeTruthy();
    const { decision } = await created.json();

    const resolver = `/api/chat-widgets/decision-resolve/${decision.id}`;
    const reads = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === resolver) reads.push(request);
    });
    await page.goto(buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'chat'));
    await ensureSidebarOpen(page);
    await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chat.id}"]`).first().click();
    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();
    // The pinned row starts the read, even on touch screens without hover.
    await expect.poll(() => reads.length).toBe(1);
    await page.locator(`.chat-decision-banner[data-decision-id="${decision.id}"] cr-bar-button`).click();
    const dialog = page.locator('.chat-decision-dialog');
    await expect(dialog.locator('[data-option-id="yes"]')).toBeVisible();
    expect(reads).toHaveLength(1);
    await expect.poll(() => page.evaluate(() =>
      performance.getEntriesByName('cretli:chat.decision.dialogFrame').length)).toBeGreaterThan(0);
    const duration = await page.evaluate(() => performance.getEntriesByName('cretli:chat.decision.dialogFrame').at(-1)?.duration);
    test.info().annotations.push({ type: 'dialog-frame-ms', description: String(duration) });
    // Reload with the resolver deliberately stalled. Only an inert title
    // should survive the page boundary, even with repeated socket refreshes.
    const gate = Promise.withResolvers();
    await page.route('**/api/chat-widgets/decision-resolve/**', async (route) => {
      await gate.promise;
      await route.continue();
    });
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.locator(`.chat-decision-banner[data-decision-id="${decision.id}"] cr-bar-button`).click({ timeout: 8000 });
      await expect(dialog.locator('[data-widget-preview]')).toHaveText(decision.title, { timeout: 4000 });
      await expect(dialog.locator('[data-option-id]')).toHaveCount(0);
    } finally {
      gate.resolve();
    }
    const banner = page.locator(`.chat-decision-banner[data-decision-id="${decision.id}"]`);
    const toast = page.locator('.cr-pwa-update-banner');
    const status = async () => (await (await page.request.get(`/api/decisions/${decision.id}${query}`)).json()).decision;

    // Picking an answer closes the dialog at once; the undo brings it back.
    await dialog.locator('[data-option-id="no"]').click();
    await expect(dialog.locator('[data-option-id="no"]')).toBeHidden({ timeout: 1000 });
    await expect(banner).toBeHidden();
    await expect(toast).toContainText('Wybrano: Nie');
    await toast.getByRole('button', { name: 'Cofnij' }).click();
    await expect(dialog.locator('[data-option-id="yes"]')).toBeVisible();
    expect((await status()).status).toBe('pending');

    // The server does not respond: the answer stays on this device and survives a reload.
    let lost = 0;
    await page.route(`**/api/decisions/${decision.id}`, async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      lost += 1;
      return route.abort('connectionfailed');
    });
    await dialog.locator('[data-option-id="yes"]').click();
    await expect(toast).toContainText('Odpowiedź zapisana na tym urządzeniu', { timeout: 10000 });
    await expect(dialog).toHaveCount(0);
    expect(lost).toBeGreaterThan(0);
    expect((await status()).status).toBe('pending');
    await page.unroute(`**/api/decisions/${decision.id}`);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect.poll(async () => (await status()).status, { timeout: 15000 }).toBe('decided');
    expect((await status()).optionId).toBe('yes');
    await expect(banner).toBeHidden();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('cretli-decision-answers'))).toBeNull();
  } finally {
    await deleteChatViaApi(page.request, chat.id);
    await fs.rm(root, { recursive: true, force: true });
  }
});

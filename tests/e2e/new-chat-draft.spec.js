import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

test('new chat: the typed message and attachment survive closing, a reload and a failed upload', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const modal = page.locator('#chat-new-modal');
  const input = modal.locator('#chat-new-message-input');
  const chip = modal.locator('.chat-new-attachment');
  const open = async () => {
    await ensureSidebarOpen(page);
    await page.locator('.sidebar-workspace-new-btn').first().click();
    await expect(modal).toBeVisible();
  };
  const close = async () => {
    await modal.locator('#chat-new-close').click();
    await expect(modal).toBeHidden();
  };

  await page.route('**/api/upload*/**', (route) => route.abort());
  await page.route('**/api/upload*', (route) => route.abort());
  await open();
  await input.fill('unsent draft');
  await modal.locator('#chat-new-attach-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await page.getByRole('button', { name: 'OK' }).click();
  await expect(modal.locator('.chat-new-attachment-retry')).toBeVisible();
  await close();
  await open();
  await expect(input).toHaveValue('unsent draft');
  await expect(chip).toHaveCount(1);

  await page.reload();
  await open();
  await expect(input).toHaveValue('unsent draft');
  await expect(modal.locator('.chat-new-attachment img')).toBeVisible();
  await expect(modal.locator('.chat-new-attachment-retry')).toBeVisible();

  await page.unroute('**/api/upload*/**');
  await page.unroute('**/api/upload*');
  await close();
  await open();
  await expect(chip).toContainText('shot.png');
  await expect(modal.locator('.chat-new-attachment-retry')).toHaveCount(0);

  await page.reload();
  await open();
  await expect(chip).toContainText('shot.png');
  await modal.locator('.chat-new-attachment-remove').click();
  await input.fill('');
  await close();
  await open();
  await expect(input).toHaveValue('');
  await expect(chip).toHaveCount(0);
});

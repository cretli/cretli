import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment } from './chat-e2e-helpers.js';

test.use({ serviceWorkers: 'block', viewport: { width: 1200, height: 900 } });

const GiB = 1024 ** 3;

test('server resources dialog shows live measurements', async ({ page }, testInfo) => {
  let level = 2;
  let free = 8.5;
  let details = 0;
  await page.route('**/api/diagnostics/resources*', (route) => {
    if (route.request().url().includes('details=1')) details += 1;
    return route.fulfill({ json: {
      level, availableBytes: free * GiB, totalBytes: 62.5 * GiB, swapRatio: 1, psi: 0.4, load: 9.7, cores: 28,
      active: 1, maxConcurrency: 2, queued: 3,
      groups: [['chrome', 16.7 * 1024 ** 2], ['java', 14.7 * 1024 ** 2], ['a-process-with-a-rather-long-name', 3.4 * 1024 ** 2]],
    } });
  });
  await ensureMockNewChatEnvironment(page);
  await page.goto('/?panel=chat');
  await page.locator('#header-resources-btn').click();
  const dialog = page.locator('cr-resource-dialog');
  const values = dialog.locator('.resource-tile-value');
  await expect(values).toHaveText(['86%', '35%', '100%', '0.4%']);
  await expect(dialog.locator('.resource-top li')).toHaveCount(3);
  await expect(dialog.locator('.resource-top .resource-bar i').first()).toHaveAttribute('style', /width:\s*100%/);
  await page.waitForTimeout(1000);
  await page.screenshot({ path: testInfo.outputPath('desktop.png') });

  // The open dialog follows new samples.
  level = 0;
  free = 50;
  await expect(values.first()).toHaveText('20%', { timeout: 8000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(1000);
  await page.screenshot({ path: testInfo.outputPath('phone.png') });
  expect(await dialog.locator('.resource-dialog').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);

  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  const seen = details;
  await page.waitForTimeout(3500);
  expect(details).toBe(seen);
});

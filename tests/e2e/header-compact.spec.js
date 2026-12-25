import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment } from './chat-e2e-helpers.js';

test.use({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });

const IDS = ['header-notifications-btn', 'header-decisions-btn', 'header-resources-btn'];

test('phone header moves status buttons to the drawer and back', async ({ page }) => {
  let level = 0;
  await page.route('**/api/diagnostics/resources*', (route) => route.fulfill({ json: {
    level, availableBytes: 1, totalBytes: 2, swapRatio: 0, psi: 0, load: 0, cores: 1, active: 0, maxConcurrency: 1, queued: 0, groups: [],
  } }));
  await page.addInitScript(() => {
    localStorage.setItem('cretli-sidebar-open', '0');
    localStorage.setItem('cretli-sidebar-pinned', '0');
  });
  await ensureMockNewChatEnvironment(page);
  await page.goto('/?panel=chat');
  const inHeader = (id) => page.locator(`.header-right > #${id}`);
  const inDrawer = (id) => page.locator(`#sidebar-footer-status > #${id}`);
  for (const id of IDS) await expect(inDrawer(id)).toHaveCount(1);
  await expect(page.locator('#connection-status-indicator')).toBeVisible();
  await expect(page.locator('#header-new-chat-btn')).toBeVisible();

  await page.locator('#header-menu-btn').click();
  for (const id of IDS) await expect(inDrawer(id)).toBeVisible();
  await page.locator('#header-notifications-btn').click();
  const panel = page.locator('#header-notifications-panel');
  await expect(panel).toBeVisible();
  // The panel must be on top of the drawer, not under it.
  await panel.locator('#notifications-settings-btn').click({ trial: true });
  await page.locator('#header-notifications-btn').click();
  await expect(panel).toBeHidden();
  await page.locator('#header-decisions-btn').click();
  await expect(page.locator('#app-sidebar')).toBeHidden();
  await expect(page.locator('#decisions-panel')).toBeVisible();

  // Short of memory: the resources warning returns to the header.
  level = 2;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(inHeader('header-resources-btn')).toBeVisible();
  level = 0;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(inDrawer('header-resources-btn')).toHaveCount(1);

  await page.setViewportSize({ width: 1200, height: 844 });
  for (const id of IDS) await expect(inHeader(id)).toBeVisible();
  expect(await page.locator('.header-right > button').evaluateAll((rows) => rows.slice(-3).map((row) => row.id)))
    .toEqual(['header-resources-btn', 'header-notifications-btn', 'header-decisions-btn']);
});

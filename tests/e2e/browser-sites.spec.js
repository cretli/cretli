import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { buildScopedPanelPath } from './spa-route-helpers.js';

test.use({ serviceWorkers: 'block' });

test('browser site permissions share one row and revoke independently', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'pl'));
  await ensureAuthenticatedPage(page);
  const auth = await (await page.request.get('/api/auth-status')).json();
  const setup = await page.request.patch('/api/settings', {
    headers: { 'X-Cretli-Csrf': auth.csrfToken },
    data: { firstRunSetupDismissed: true, workspaceAddPath: process.cwd(), workspaceAddAs: 'folder' },
  });
  expect(setup.ok()).toBe(true);
  const { workspaces } = await (await page.request.get('/api/workspaces')).json();
  const ws = workspaces.find((w) => w.workspaceKey && w.folders?.[0]?.folderKey);
  const path = buildScopedPanelPath(ws.workspaceKey, ws.folders[0].folderKey, 'settings', 'workspace-browser');
  await page.goto(path);
  const sites = page.locator('#browser-sites');
  const input = sites.locator('[data-role="domain-input"] input');
  const share = sites.locator('[data-role="add-domain"]');
  await input.fill('http://localhost:3000');
  await expect(share.locator('button')).toBeDisabled();
  await input.fill('https://shop.example.com/order');
  await share.click();
  const row = sites.locator('li').filter({ hasText: 'https://shop.example.com' });
  await expect(row).toHaveCount(1);
  await input.fill('shop.example.com');
  await sites.getByText('Zezwól w projekcie', { exact: true }).click();
  await expect(row.getByText('Cofnij w projekcie')).toBeVisible();
  await expect(row).toHaveCount(1);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await expect.poll(() => sites.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await row.locator('[data-role="remove-domain"]').click();
  await expect(row.locator('[data-role="remove-domain"]')).toHaveCount(0);
  await row.getByText('Cofnij w projekcie').click();
  await expect(row).toHaveCount(0);
});

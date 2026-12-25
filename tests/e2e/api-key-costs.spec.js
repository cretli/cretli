import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { ensureScopedRouteContext, buildScopedPanelPath } from './spa-route-helpers.js';

test('API cost report fits a phone, saves a budget and expands history', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  const row = { provider: 'openai', keyTag: 'key-12345678', model: 'example-model-with-a-long-name-for-layout', feature: 'auto-title' };
  await page.route('**/api/usage/api-key-costs', route => route.fulfill({ json: {
    ok: true, today: '2026-03-20',
    rows: [{ ...row, day: '2026-03-19', tokens: 100, micros: 810000, missing: 0 }],
    recent: Array.from({ length: 6 }, () => ({ ...row, at: '2026-03-19T10:00:00Z', usd: 0.00015 })),
  } }));
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'usage-api-keys'));
  const report = page.locator('#usage-api-key-costs');
  const card = report.locator('article').filter({ hasText: 'OpenAI' });
  await expect(card).toBeVisible({ timeout: 10000 });
  await card.locator('summary').first().click();
  await card.locator('input').first().fill('1');
  await card.locator('cr-bar-button').click();
  await expect(card.locator('[role=alert]')).toContainText('81%');
  await card.locator('summary').last().click();
  await expect(report.locator('.key-price')).toHaveCount(5);
  await report.locator(':scope > cr-bar-button').click();
  await expect(report.locator('.key-price')).toHaveCount(6);
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    expect(await report.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }
});

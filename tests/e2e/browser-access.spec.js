import { test, expect } from '@playwright/test';
import { clickSidebarFooterButton, ensureMockNewChatEnvironment } from './chat-e2e-helpers.js';

for (const width of [390, 1440]) {
  test(`global browser approval outside the requesting chat (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    let prompts = [];
    let fail = true;
    const answers = [];
    await page.route('**/api/browser/requests', (route) => route.fulfill({ json: { ok: true, prompts } }));
    await page.route('**/api/browser/access/chrome-1', (route) => {
      if (fail) return route.fulfill({ status: 500, json: { ok: false, code: 'temporary' } });
      answers.push(route.request().postDataJSON());
      prompts = prompts.filter((prompt) => prompt.id !== 'chrome-1');
      return route.fulfill({ json: { ok: true } });
    });
    await page.route('**/api/browser/consent/nav-1', (route) => {
      answers.push(route.request().postDataJSON());
      prompts = [];
      return route.fulfill({ json: { ok: true } });
    });
    await ensureMockNewChatEnvironment(page);
    await clickSidebarFooterButton(page, '#header-settings-btn');
    await expect(page.locator('#settings-panel')).toBeVisible();
    prompts = [
      { id: 'chrome-1', chatId: 'background-chat', chatTitle: 'Checkout preview', kind: 'chrome' },
      { id: 'nav-1', chatId: 'other-chat', chatTitle: 'Docs preview', kind: 'navigation', canShare: true, origin: 'https://example.com' },
    ];
    // No consent event: the global fallback must work without that chat's socket.
    const panel = page.locator('cr-browser-access-dialog cr-dialog');
    const dialog = panel.getByRole('dialog');
    await expect(dialog).toBeVisible({ timeout: 12_000 });
    await expect(panel).toContainText('Checkout preview');
    await expect(panel).toContainText('Claude in Chrome');
    const box = await dialog.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const allow = panel.getByRole('button', { name: /Allow for this run|Zezwól na to uruchomienie/ });
    await allow.click();
    await expect(panel.getByRole('alert')).toBeVisible();
    await expect(panel).toContainText('Checkout preview');
    fail = false;
    await page.screenshot({ path: `test-results/browser-access-${width}.png` });
    await panel.getByRole('button', { name: /Allow for this chat session|Zezwól na całą sesję czatu/ }).click();
    await expect(panel).toContainText('Docs preview');
    await expect(panel).toContainText('https://example.com');
    const choices = panel.locator('.cr-choice-item');
    await expect(choices).toHaveCount(3);
    const rows = await choices.evaluateAll(items => items.map(item => {
      const { x, width, top, bottom } = item.getBoundingClientRect();
      return { x, width, top, bottom, overflow: item.scrollWidth > item.clientWidth };
    }));
    for (const [index, row] of rows.entries()) {
      expect(row.overflow).toBe(false);
      expect(row.x).toBe(rows[0].x);
      expect(row.width).toBe(rows[0].width);
      if (index) expect(row.top).toBeGreaterThan(rows[index - 1].bottom);
    }
    await page.screenshot({ path: `test-results/browser-site-${width}.png` });
    await panel.getByRole('button', { name: /^(Deny|Odmów)$/ }).click();
    await expect(panel).toHaveCount(0);
    expect(answers).toEqual([
      { chatId: 'background-chat', decision: 'session' },
      { chatId: 'other-chat', decision: 'deny' },
    ]);
    await expect(page.locator('#settings-panel')).toBeVisible();
  });
}

for (const width of [390, 1440]) {
  test(`scope and duration choice, grant list and revoke (${width}px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    let prompts = [{ id: 'chrome-2', chatId: 'bg', chatTitle: 'Billing', kind: 'chrome', actor: 'chat', workspaceLabel: 'acme',
      scopes: ['run', 'chat', 'workspace'], persistentAvailable: false }];
    let grants = [{ id: 'g1', scope: 'workspace', duration: 'h1', actor: 'chat', workspaceLabel: 'acme', expiresAt: Date.now() + 3600_000, useCount: 2 }];
    const answers = [];
    const revoked = [];
    await page.route('**/api/browser/requests', (route) => route.fulfill({ json: { ok: true, prompts } }));
    await page.route(/\/api\/browser\/access\/grants(\?.*)?$/, (route) => route.fulfill({ json: { ok: true, killed: false, grants, audit: [] } }));
    await page.route('**/api/browser/access/grants/g1', (route) => { revoked.push(route.request().method()); grants = []; return route.fulfill({ json: { ok: true } }); });
    await page.route('**/api/browser/access/chrome-2', (route) => { answers.push(route.request().postDataJSON()); prompts = []; return route.fulfill({ json: { ok: true } }); });
    await ensureMockNewChatEnvironment(page);
    const panel = page.locator('cr-browser-access-dialog cr-dialog');
    await expect(panel).toContainText('acme', { timeout: 12_000 });
    await expect(panel).toContainText(/cannot restrict which sites|nie ogranicza/);
    const rootSize = await page.locator('html').evaluate(el => parseFloat(getComputedStyle(el).fontSize));
    for (const id of ['access-scope', 'access-duration']) {
      const label = panel.locator('label[for="' + id + '"]');
      const trigger = panel.locator('#' + id + ' .trigger');
      await label.click();
      await expect(trigger).toBeFocused();
      await expect(trigger).toHaveAccessibleName(await label.innerText());
      await expect(trigger).toHaveCSS('font-size', Number((rootSize * 0.875).toFixed(2)) + 'px');
    }
    const box = await panel.getByRole('dialog').boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    await panel.getByRole('button', { name: /Allow with these settings|Zezwól z tymi ustawieniami/ }).click();
    await expect(panel).toHaveCount(0);
    expect(answers).toEqual([{ chatId: 'bg', decision: 'grant', scope: 'run', duration: 'login' }]);
    // The manager lives in a Settings tab that may be collapsed in the tree; drive it through its own DOM.
    const manager = page.locator('cr-chrome-access-manager');
    await manager.evaluate((el) => el.refresh());
    await expect(manager).toContainText('acme');
    await manager.evaluate((el) => el.shadowRoot.querySelector('li cr-bar-button').click());
    await expect.poll(() => revoked).toEqual(['DELETE']);
  });
}


import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { buildScopedPanelPath } from './spa-route-helpers.js';
import { SPA_SETTINGS_TABS, remapSettingsTab } from '../../lib/spa-routes.js';

test.use({ serviceWorkers: 'block' });

async function openAppearance(page) {
  await page.setViewportSize({ width: 320, height: 800 });
  await page.addInitScript(() => {
    localStorage.setItem('cretli-lang', 'pl');
    localStorage.setItem('cretli-debug-status', '1');
  });
  await ensureAuthenticatedPage(page);
  const auth = await (await page.request.get('/api/auth-status')).json();
  const setup = await page.request.patch('/api/settings', {
    headers: { 'X-Cretli-Csrf': auth.csrfToken },
    data: { firstRunSetupDismissed: true, workspaceAddPath: process.cwd(), workspaceAddAs: 'folder' },
  });
  expect(setup.ok()).toBe(true);
  await page.reload();
  const wsRes = await (await page.request.get('/api/workspaces')).json();
  const ws = (wsRes.workspaces || []).find((w) => w.workspaceKey && w.folders?.[0]?.folderKey);
  expect(ws, 'registered workspace').toBeTruthy();
  const settingsPath = (tab, panel = 'settings') => buildScopedPanelPath(ws.workspaceKey, ws.folders[0].folderKey, panel, tab);
  for (const route of ['android-play', 'esp32', 'device-registry']) {
    expect((await page.request.get(settingsPath(route))).ok(), route).toBe(true);
  }
  await page.waitForFunction(() => window.__crAppBootReady === true);
  await page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, settingsPath('interface'));
  await page.locator('#settings-panel.active').waitFor();
  return settingsPath;
}

async function checkSettingsLayout(page, targetPath, tab) {
  const result = await page.evaluate(async (path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const panel = document.querySelector('#settings-panel');
    const body = panel.querySelector('.settings-sections');
    const footer = panel.querySelector('[data-settings-footer-for]:not([hidden])');
    const hosts = [body, footer, panel.querySelector('#settings-embedded-panel-host .panel.active')];
    return {
      active: panel.dataset.activeSettingsTab,
      overflow: hosts.filter(el => el && el.scrollWidth > el.clientWidth + 1).map(el => [
        el.className, el.scrollWidth - el.clientWidth,
        [...el.querySelectorAll('*')].filter(child => child.getBoundingClientRect().right > innerWidth + 1)
          .slice(0, 4).map(child => child.id || child.className || child.tagName),
      ]),
    };
  }, targetPath);
  expect.soft(result.overflow, tab).toEqual([]);
  expect.soft(result.active, tab).toBe(tab);
}

test('settings sections fit phone and desktop in both themes', async ({ page }) => {
  test.setTimeout(120_000);
  const settingsPath = await openAppearance(page);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    for (const theme of ['dark', 'light']) {
      await page.locator('#theme-gallery').evaluate((el, id) => el.choose(id), 'cretli-' + theme);
      await expect.poll(() => page.evaluate(() => document.body.classList.contains('theme-light'))).toBe(theme === 'light');
      await test.step(`${theme} ${width}px`, async () => {
        for (const tab of new Set(SPA_SETTINGS_TABS.map(remapSettingsTab))) {
          await checkSettingsLayout(page, settingsPath(tab), tab);
        }
      });
    }
  }
});

test('Polish settings pages fit a narrow phone', async ({ page }) => {
  const settingsPath = await openAppearance(page);
  const tabs = [...new Set(SPA_SETTINGS_TABS.map(remapSettingsTab))];
  for (const tab of tabs) {
    const targetPath = settingsPath(tab);
    await checkSettingsLayout(page, targetPath, tab);
    if (tab === 'harness') {
      await expect(page.locator('#header-settings-title')).toHaveText('Dostawcy AI');
      const codex = page.locator('#harness-setup-status [data-harness-id="codex"] .harness-setup-status-item');
      await expect(codex).toBeVisible();
      expect(await codex.evaluate(el => el.clientWidth)).toBeGreaterThan(200);
      await expect(page.locator('#harness-setup-status .provider-default')).toHaveCount(1);
      const providers = page.locator('#harness-setup-status');
      await expect(providers.locator('[data-check-provider]')).toHaveCount(12);
      await page.route('**/api/deepseek/models?refresh=1', route => route.fulfill({
        json: { ok: true, modelsSource: 'live', refreshRequested: true, models: [{ value: 'sample' }] },
      }));
      await providers.locator('[data-check-provider="deepseek"]').click();
      await expect(providers.locator('[data-result="catalogOk"]')).toBeVisible();
      for (const width of [320, 390, 768, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        expect.soft(await providers.evaluate(el => el.scrollWidth - el.clientWidth), 'Providers ' + width).toBeLessThanOrEqual(1);
      }
      await page.setViewportSize({ width: 320, height: 800 });
      await codex.click();
      const pages = page.locator('.settings-provider-pages');
      await expect(pages.locator('[aria-current="page"]')).toHaveText('Dostęp');
      await pages.locator('[data-provider-page="harness-codex-models"]').click();
      await expect(page.locator('#settings-panel')).toHaveAttribute('data-active-settings-tab', 'harness-codex-models');
      await expect(pages.locator('[aria-current="page"]')).toHaveText('Modele');
      expect(await pages.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    }
    if (tab === 'esp32') {
      await expect(page.locator('#esp32-settings [data-ota-add]')).toBeVisible();
      await expect(page.locator('#esp32-settings [data-ota-file]')).toBeVisible();
    }
  }
  // Work views live outside Settings: test devices and the remote desktop.
  const openPanel = (panel) => page.evaluate((path) => {
    history.pushState({}, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, settingsPath(undefined, panel));
  await openPanel('desktop');
  await expect(page.locator('#desktop-panel.active cr-desktop-panel .desktop-panel')).toBeVisible();
  expect(await page.locator('#desktop-panel .cr-page-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await openPanel('devices');
  await page.locator('#devices-panel.active').waitFor();
  const strip = page.locator('#devices-root .devices-tabs');
  await expect(strip).toBeVisible();
  await strip.locator('[data-tab="android"]').click();
  await expect(page.locator('#devices-root .android-panel')).toBeVisible();
  for (const width of [320, 390, 768, 1280]) {
  await page.setViewportSize({ width, height: 800 });
  await expect(strip.getByRole('tab')).toHaveCount(3);
  expect(await strip.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  const excess = await page.locator('#devices-root').evaluate(el => el.scrollWidth - el.clientWidth);
  expect.soft(excess, `Android at ${width}px`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 320, height: 800 });
  await expect(page.locator('#devices-root [data-installation-oauth]')).toHaveCount(0);
  await page.locator('#devices-root [data-play-settings]').click();
  const play = page.locator('.settings-section[data-settings-tab="android-play"]');
  await expect(play.locator('[data-folder-oauth]')).toBeVisible();
  await expect(play.locator('cr-scope-badge[scope=folder]')).toBeVisible();
  await play.locator('.play-views [value=global]').click();
  await expect(play.locator('[data-installation-oauth]')).toBeVisible();
  await expect(play.locator('cr-scope-badge[scope=global]')).toBeVisible();
  await expect(page.locator('#android-play-settings [name=packageName]')).toHaveCount(0);
  await expect(page.locator('#header-settings-title')).toHaveText('Google Play');
});

test('component gallery uses shared controls on phones and desktops in both themes', async ({ page }, testInfo) => {
  await openAppearance(page);
  const gallery = page.locator('#ui-catalog');
  await gallery.locator('summary').click({ timeout: 5000 });
  const grid = gallery.locator('.ui-catalog-grid');
  await expect(grid).toBeVisible();
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    for (const theme of ['dark', 'light']) {
      await page.locator('#theme-gallery').evaluate((el, id) => el.choose(id), 'cretli-' + theme);
      await expect.poll(() => page.evaluate(() => document.body.classList.contains('theme-light'))).toBe(theme === 'light');
      await expect(grid).toBeVisible();
      for (const [index, card] of (await grid.locator('.cr-card').all()).entries()) {
        await card.screenshot({ animations: 'disabled', path: testInfo.outputPath(theme + width + '-' + index + '.png') });
      }
      expect(await grid.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const menu = gallery.locator('cr-dropdown-menu');
      await gallery.locator('cr-bar-button').filter({ hasText: 'Menu' }).click({ timeout: 3000 });
      await expect(menu).toBeVisible();
      const option = menu.locator('[role=option]').first();
      expect((await option.boundingBox()).height).toBeGreaterThanOrEqual(width === 320 ? 40 : 32);
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
    }
  }
  await gallery.locator('cr-bar-button[variant=primary]').click({ timeout: 3000 });
  await expect(page.locator('body > cr-dialog[open]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('body > cr-dialog[open]')).toHaveCount(0);
  await gallery.locator('cr-bar-button').filter({ hasText: 'Panel boczny' }).click();
  await expect(page.locator('body > cr-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('body > cr-sheet')).toHaveCount(0);
  await gallery.locator('cr-bar-button').filter({ hasText: 'Wybierz plik' }).click();
  const files = page.locator('body > cr-fs-picker .cr-fs-row');
  await expect(files).toHaveCount(2);
  await files.first().click();
  await expect(files.first()).toHaveAttribute('data-selected', '');
  await page.keyboard.press('Escape');
  await expect(page.locator('body > cr-fs-picker')).toHaveCount(0);
  await gallery.locator('summary').click();
  await expect(grid).toHaveCount(0);
});

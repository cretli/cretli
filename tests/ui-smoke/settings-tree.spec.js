import { pl } from '../../app_front/i18n/pl.js';
import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage, ensureSidebarOpen } from '../e2e/chat-e2e-helpers.js';
import { ensureScopedRouteContext, buildScopedPanelPath, cretliCsrfHeaders } from '../e2e/spa-route-helpers.js';

for (const mobile of [false, true]) {
  test(`Settings tree toggles without navigation and keeps nested guides (${mobile ? 'touch' : 'desktop'})`, async ({ browser }, testInfo) => {
    const context = await browser.newContext({
      viewport: mobile ? { width: 390, height: 844 } : { width: 1440, height: 900 },
      isMobile: mobile, hasTouch: mobile, serviceWorkers: 'block',
    });
    const page = await context.newPage();
    try {
      await ensureAuthenticatedPage(page);
      const scope = await ensureScopedRouteContext(page.request);
      await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'harness-codex-models'));
      await expect(page.locator('#settings-panel.active')).toBeVisible();
      if (mobile) await page.locator('#header-menu-btn').click();
      else expect(await ensureSidebarOpen(page)).toBe(true);
      const nav = page.locator('#sidebar-settings-tree');
      await expect(nav).toBeVisible();
      const filter = page.locator('#sidebar-settings-scope');
      await filter.locator('[value=project]').click();
      await expect(nav.locator('[data-settings-node="interface"]')).toHaveCount(0);
      await expect(nav.locator('[data-settings-node="watcher"]')).toBeVisible();
      const search = page.locator('#sidebar-settings-search input');
      expect((await search.boundingBox()).height).toBeCloseTo((await filter.boundingBox()).height, 1);
      await search.fill('Google Play');
      await expect(page.locator('#settings-search-results')).toContainText('Google Play');
      await search.fill('');
      await filter.locator('[value=global]').click();
      await expect(nav.locator('[data-settings-node="watcher"]')).toHaveCount(0);
      await expect(nav.locator('[data-settings-node="interface"]')).toBeVisible();
      await filter.locator('[value=all]').click();
      const connections = nav.locator('[data-settings-node="harness"]');
      // Provider pages are listed once and follow the harness in the content picker.
      const current = nav.locator('[data-settings-node="harness-provider-models"]');
      // Layout B lists the AI connection pages directly under their root, so the
      // three-level branch behaviour is checked on Integrations > MCP.
      const root = nav.locator('[data-settings-node="integrations"]');
      const provider = nav.locator('[data-settings-node="mcp"]');
      const leaf = nav.locator('[data-settings-node="mcp-clients"]');
      await expect(connections).toHaveAttribute('aria-expanded', 'true');
      await expect(nav.locator('[data-settings-node="harness-overview-plugins"]')).toBeVisible();
      await expect(nav.locator('[data-settings-node="harness-overview"]')).toHaveCount(0);
      await expect(current).toHaveAttribute('aria-current', 'page');
      await expect(current).toHaveAttribute('data-settings-tab', 'harness-codex-models');
      await expect(nav.locator('[data-settings-node="harness-codex"]')).toHaveCount(0);
      await root.click();
      await expect(provider).toHaveAttribute('aria-expanded', 'false');
      await provider.click();
      await expect(provider).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('.settings-heading')).toHaveCount(0);
      await expect(page.locator('#header-settings-title')).toBeVisible();
      const notificationsGroup = nav.locator('[data-settings-node="interface-notifications"]');
      const beforeGroup = page.url();
      await notificationsGroup.click();
      await expect(notificationsGroup).toHaveAttribute('aria-expanded', 'true');
      expect(page.url()).toBe(beforeGroup);
      await notificationsGroup.click();
      await expect(notificationsGroup).toHaveAttribute('aria-expanded', 'false');
      const url = page.url();
      // Click the label, away from the chevron: this must never navigate.
      await provider.locator('.sidebar-workspace-title').click();
      await expect(provider).toHaveAttribute('aria-expanded', 'false');
      await expect(leaf).toHaveCount(0);
      expect(page.url()).toBe(url);
      await provider.press('Enter');
      await expect(provider).toHaveAttribute('aria-expanded', 'true');
      await expect(leaf).toBeVisible();
      await provider.press('ArrowLeft');
      await expect(provider).toHaveAttribute('aria-expanded', 'false');
      await provider.press('ArrowRight');
      await expect(leaf).toBeVisible();
      await root.locator('.sidebar-workspace-title').click();
      await expect(root).toHaveAttribute('aria-expanded', 'false');
      expect(page.url()).toBe(url);
      await root.press('Space');
      await expect(leaf).toBeVisible();
      const layout = await nav.evaluate(tree => {
        const row = tree.querySelector('[data-settings-node="integrations"]');
        const child = tree.querySelector('[data-settings-node="mcp-clients"]');
        const last = tree.querySelector('#settings-children-mcp > li:last-child');
        const group = row.closest('.sidebar-settings-group').querySelector('.sidebar-settings-group-header');
        const parent = tree.querySelector('[data-settings-node="mcp"] .sidebar-chat-item-harness');
        return {
          padding: parseFloat(getComputedStyle(tree).paddingLeft),
          rowInset: group.getBoundingClientRect().left - tree.getBoundingClientRect().left,
          childOffset: child.querySelector(".sidebar-chat-item-harness").getBoundingClientRect().left - parent.getBoundingClientRect().left,
          height: row.getBoundingClientRect().height,
          position: getComputedStyle(row).position,
          nested: child.closest('ul').parentElement.closest('ul').id,
          guideHeight: parseFloat(getComputedStyle(last, '::before').height),
          lastHeight: last.querySelector('button').getBoundingClientRect().height,
          guideColor: getComputedStyle(last, '::before').borderLeftColor,
        };
      });
      expect(layout.padding).toBeGreaterThan(0);
      expect(layout.rowInset).toBeCloseTo(layout.padding, 1);
      expect(layout.position).toBe('relative');
      // A child's icon starts at or past its parent's icon, never under its chevron.
      expect(layout.childOffset).toBeGreaterThanOrEqual(0);
      expect(layout.nested).toBe('settings-children-integrations');
      expect(layout.guideHeight).toBeCloseTo(layout.lastHeight / 2, 0);
      // Rows share the chat list row height on every pointer type.
      expect(layout.height).toBeCloseTo(layout.lastHeight, 0);
      await page.locator('#app-sidebar').screenshot({ path: testInfo.outputPath('settings-tree.png') });
      await nav.locator('[data-settings-node="harness-provider-keys"]').click();
      await expect(page.locator('#settings-panel')).toHaveAttribute('data-active-settings-tab', 'harness-codex-keys');
      await expect(page.locator('#header-menu-btn')).toHaveAttribute('aria-label', /Back to settings|Wróć do ustawień/);
      await page.locator('#header-menu-btn').click();
      await expect(page.locator('#settings-panel')).toHaveAttribute('data-settings-view', 'list');
      await expect(page.locator('body')).toHaveAttribute('data-sidebar-mode', 'settings');
      await expect(nav).toBeVisible();
      await expect(page.locator('#settings-panel.active')).toBeAttached();
      if (mobile) await page.locator('#sidebar-close-btn').click();
      await page.locator('#header-menu-btn').click();
      await expect(page.locator('body')).toHaveAttribute('data-sidebar-mode', 'settings');

      await testInfo.attach('layout', { body: JSON.stringify(layout), contentType: 'application/json' });
    } finally {
      await context.close();
    }
  });
}

test('Settings tree starts collapsed when opened without a tab', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await ensureAuthenticatedPage(page);
    const scope = await ensureScopedRouteContext(page.request);
    // Expand a branch in an earlier visit; a fresh visit must not restore it.
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'harness-codex-models'));
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings'));
    await expect(page.locator('#settings-panel.active')).toBeVisible();
    expect(await ensureSidebarOpen(page)).toBe(true);
    const nav = page.locator('#sidebar-settings-tree');
    await expect(nav.locator('[data-settings-node="harness"]')).toHaveAttribute('aria-expanded', 'false');
    await expect(nav.locator('[aria-expanded="true"]')).toHaveCount(0);
    // The menu button turns into a gear; the close button next to it leaves settings.
    await expect(page.locator('#header-menu-btn .mdi')).toHaveClass(/mdi-cog/);
    const exit = page.locator('#header-settings-exit-btn');
    await expect(exit).toBeVisible();
    await exit.click();
    await expect(page.locator('body')).toHaveAttribute('data-sidebar-mode', 'chats');
    await expect(page.locator('#settings-panel.active')).toHaveCount(0);
    await expect(exit).toBeHidden();
    await expect(page.locator('#header-menu-btn .mdi')).toHaveClass(/mdi-menu/);
  } finally {
    await context.close();
  }
});

test('Harness picker switches provider pages and the sidebar follows', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
  const page = await context.newPage();
  try {
    await ensureAuthenticatedPage(page);
    const scope = await ensureScopedRouteContext(page.request);
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'harness-codex-models'));
    await expect(page.locator('#settings-panel.active')).toBeVisible();
    expect(await ensureSidebarOpen(page)).toBe(true);
    const picker = page.locator('#settings-harness-picker');
    await expect(picker).toBeVisible();
    await expect.poll(() => picker.evaluate(el => /** @type {any} */ (el).value)).toBe('codex');
    await picker.getByRole('option', { name: 'Claude' }).click();
    // Same page (Models), other harness.
    await expect(page.locator('#settings-panel')).toHaveAttribute('data-active-settings-tab', 'harness-claude-models');
    const nav = page.locator('#sidebar-settings-tree');
    await expect(nav.locator('[data-settings-node="harness-provider-models"]')).toHaveAttribute('data-settings-tab', 'harness-claude-models');
    await expect(nav.locator('[data-settings-node="harness-provider-keys"]')).toHaveAttribute('data-settings-tab', 'harness-claude-keys');
    await page.screenshot({ path: test.info().outputPath('harness-picker.png') });
    // Pages outside the provider set hide the picker.
    await nav.locator('[data-settings-node="harness-overview-plugins"]').click();
    await expect(page.locator('#settings-panel')).toHaveAttribute('data-active-settings-tab', 'harness-overview-plugins');
    await expect(picker).toBeHidden();
  } finally {
    await context.close();
  }
});

test('Google Play separates installation, selected folder and statistics on a phone', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'pl'));
  await page.setViewportSize({ width: 360, height: 760 });
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  const project = { folder: '/example/my-app', packageName: 'com.example.mobile' };
  await page.route('**/api/devices/android/play/**', route => {
    const url = new URL(route.request().url());
    const responses = {
      projects: { projects: [project, { folder: '/example/Alpha', packageName: 'com.example.alpha' }] },
      status: { configured: true, connected: true, signingConfigured: true, tokenSource: 'inherited' },
      'release-defaults': { packageName: project.packageName },
      'auto-approve': { mode: 'off', packageName: project.packageName, used: 0, limit: 10 },
    };
    return route.fulfill({ json: { ok: true, ...responses[url.pathname.split('/').pop()] } });
  });
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'android-play'));
  const panel = page.locator('#android-play-settings cr-play-panel');
  const section = page.locator('section[data-settings-tab=android-play]');
  await panel.locator('.play-views [value=project]').click();
  await panel.locator('[name=playProject]').click();
  const menu = page.locator('cr-workspace-menu[density=comfortable]');
  const rows = menu.getByRole('option');
  await expect(rows).toHaveCount(3);
  await menu.locator('[aria-pressed]').click();
  await expect(rows).toHaveCount(2);
  await menu.evaluate((el, folder) => {
    el.items = el.items.map(row => ({ ...row, lastActivity: row.value === folder ? 100 : 200 }));
  }, project.folder);
  await menu.locator('.workspace-menu-tools button').last().click();
  await expect(rows.first()).toHaveAttribute('data-value', '/example/Alpha');
  await menu.evaluate((el, folder) => {
    el.items = el.items.map(row => row.value === folder ? { ...row, lastActivity: 300 } : row);
  }, project.folder);
  await expect(rows.first()).toHaveAttribute('data-value', project.folder);
  await expect(menu.locator('.workspace-menu-tools button').last()).toHaveText(pl.workspace.recentOrder);
  await menu.locator('.workspace-menu-tools button').last().click();
  await expect(rows.first()).toHaveAttribute('data-value', '/example/Alpha');
  await menu.locator('.workspace-menu-tools button').last().click();
  await expect(rows.first()).toHaveAttribute('data-value', project.folder);
  await menu.getByRole('searchbox').fill('mobile my-app');
  await expect(rows).toHaveCount(1);
  await expect(rows.locator('.sidebar-ws-marker')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('play-menu.png') });
  await rows.click();
  await expect(panel.locator('[name=playProject] .sidebar-ws-marker')).toBeVisible();
  await expect(section.locator('cr-scope-badge')).toContainText(project.folder);
  await expect(panel.locator('[name=autoPackage] input')).toHaveValue(project.packageName);
  await expect(panel.locator('[data-play-view=global]')).toBeHidden();
  await expect(panel.locator('cr-play-stats')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('play-project.png') });
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 480, height: 1110 });
  await page.screenshot({ path: test.info().outputPath('play-scale.png') });
  await page.setViewportSize({ width: 360, height: 760 });
  await panel.locator('.play-views [value=global]').click();
  await expect(section).toHaveAttribute('data-settings-scope', 'global');
  await expect(panel.locator('[data-auto-approve]')).toBeHidden();
  await expect(panel.locator('[data-installation-oauth]')).toBeVisible();
  await panel.locator('.play-views [value=stats]').click();
  await expect(panel.locator('cr-play-stats')).toBeVisible();
  await expect(panel.locator('[data-installation-oauth]')).toBeHidden();
});

test('Sidebar and Google Play share the configured project marker and name', async ({ page }) => {
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  const data = await (await page.request.get('/api/workspaces')).json();
  const project = data.workspaces.find(row => row.workspaceKey === scope.workspaceKey);
  const headers = await cretliCsrfHeaders(page.request);
  const response = await page.request.patch('/api/settings', { headers, data: {
    workspaceSidebarConfig: { [project.workspaceFile || project.id]: { icon: '🚀', color: 'blue', label: 'Acme Studio' } },
  } });
  expect(response.ok()).toBeTruthy();
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'chat'));
  await ensureSidebarOpen(page);
  const references = new Map();
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await ensureSidebarOpen(page);
    const reference = await page.locator('#sidebar-active-workspace').boundingBox();
    expect(reference.height).toBe((await page.locator('#sidebar-content-modes').boundingBox()).height);
    references.set(width, reference.height);
  }
  await page.locator('#sidebar-active-workspace').click();
  const menu = page.locator('#sidebar-workspace-menu');
  const sort = menu.locator('.workspace-menu-tools button').last();
  await sort.click();
  await expect(sort).toHaveText('Recently active');
  await menu.getByRole('searchbox').fill('studio ACME');
  const option = menu.getByRole('option');
  await expect(option).toHaveCount(1);
  await expect(option.locator('.sidebar-ws-marker')).toHaveText('🚀');
  await menu.getByRole('searchbox').press('ArrowDown');
  await expect(option).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await page.route('**/api/devices/android/play/projects', route => route.fulfill({
    json: { projects: [{ folder: '/example/other', packageName: 'com.example.other' }] },
  }));
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'android-play'));
  const trigger = page.locator('[name=playProject]');
  await expect(trigger).toContainText('Acme Studio');
  await expect(trigger.locator('.sidebar-ws-marker.ws-color-blue')).toHaveText('🚀');
  const panel = page.locator('#android-play-settings cr-play-panel');
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    for (const selector of ['.play-views', '[name=playProject]', '[name=autoPackage] input',
      '[name=autoMode] button', '.play-package-row cr-bar-button button', '[data-auto-disable] button']) {
      const field = panel.locator(selector);
      await expect(field).toBeVisible();
      expect((await field.boundingBox()).height, selector + ' at ' + width).toBeCloseTo(references.get(width), 1);
    }
  }
});

test('Settings fields and footer actions match the sidebar at both densities', async ({ page }) => {
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'chat'));
  const heights = new Map();
  for (const width of [360, 1280]) {
    await page.setViewportSize({ width, height: 800 });
    await ensureSidebarOpen(page);
    heights.set(width, (await page.locator('#sidebar-active-workspace').boundingBox()).height);
  }
  for (const [tab, selectors] of [
    ['connection', ['#lan-host-input input', '#lan-save-btn button']],
    ['chat-quick-replies', ['#chat-quick-replies-scope .trigger', '#chat-quick-replies-save button']],
    ['usage-limits', ['#usage-limits-reload button']],
  ]) {
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', tab));
    for (const [width, height] of heights) {
      await page.setViewportSize({ width, height: 800 });
      for (const selector of selectors) {
        const control = page.locator(selector);
        await expect(control).toBeVisible();
        expect((await control.boundingBox()).height, selector + ' at ' + width).toBeCloseTo(height, 1);
      }
    }
  }
});

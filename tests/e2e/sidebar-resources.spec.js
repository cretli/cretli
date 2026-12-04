import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureAuthenticatedPage, ensureSidebarOpen } from './chat-e2e-helpers.js';
import { buildScopedPanelPath, cretliCsrfHeaders } from './spa-route-helpers.js';

test.use({ serviceWorkers: 'block' });

async function dragWorkspaceIcon(page, distance, touch, verify, cancel = false) {
  const rect = await page.locator('#sidebar-active-workspace').boundingBox();
  const start = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const session = touch ? await page.context().newCDPSession(page) : null;
  try {
    if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
    else { await page.mouse.move(start.x, start.y); await page.mouse.down(); }
    for (let step = 1; step <= 8; step++) {
      const point = { x: start.x, y: start.y + distance * step / 8 };
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, id: 1 }] });
      else await page.mouse.move(point.x, point.y);
    }
    await verify();
  } finally {
    if (session) {
      await session.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
      await session.detach();
    } else await page.mouse.up();
  }
}

for (const width of [1440, 375]) {
  test(`sidebar Todo and Files share the workspace, open resources and preserve their trees at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('cretli-lang', 'pl');
      localStorage.setItem('cretli-haptics', '1');
      window.workspaceTicks = [];
      Object.defineProperty(navigator, 'vibrate', { value: (pattern) => { window.workspaceTicks.push(pattern); return true; } });
      if (!sessionStorage.getItem('resource-test-initialized')) {
        localStorage.setItem('cretli-sidebar-content', 'chats');
        sessionStorage.setItem('resource-test-initialized', '1');
      }
    });
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-sidebar-resources-'));
    await fs.mkdir(path.join(root, 'guide'));
    await fs.writeFile(path.join(root, 'guide', 'example.md'), '# Sidebar file\n\nFile preview from sidebar.');
    await fs.writeFile(path.join(root, 'root.txt'), 'Root file');
    const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-sidebar-other-'));
    await fs.writeFile(path.join(otherRoot, 'other.txt'), 'Other workspace');
    try {
      await ensureAuthenticatedPage(page);
      const headers = await cretliCsrfHeaders(page.request);
      for (const dir of [root, otherRoot]) {
        expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: dir, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
      }
      const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
      const scopeFor = (dir) => {
        const workspace = all.workspaces.find((row) => row.folders?.some((folder) => folder.resolvedPath === dir));
        const folder = workspace.folders.find((row) => row.resolvedPath === dir);
        return { workspaceKey: workspace.workspaceKey, folderKey: folder.folderKey, workspaceFile: workspace.workspaceFile || workspace.id };
      };
      const scope = scopeFor(root);
      expect((await page.request.patch('/api/settings', { headers, data: { workspaceSidebarConfig: {
        [scope.workspaceFile]: { icon: '🚀', color: 'blue', label: 'Acme' },
        [scopeFor(otherRoot).workspaceFile]: { color: 'green', label: 'Other workspace' },
      } } })).ok()).toBeTruthy();
      const query = `?workspaceFolder=${encodeURIComponent(root)}`;
      const parentResponse = await page.request.post(`/api/todos${query}`, { headers, data: { title: 'Sidebar parent', status: 'idea' } });
      expect(parentResponse.ok()).toBeTruthy();
      const parent = (await parentResponse.json()).item.id;
      const childResponse = await page.request.post(`/api/todos${query}`, { headers, data: { title: 'Sidebar child', parentId: parent, status: 'idea' } });
      expect(childResponse.ok()).toBeTruthy();
      const child = (await childResponse.json()).item.id;
      const laterResponse = await page.request.post(`/api/todos${query}`, { headers, data: { title: 'Sidebar later', status: 'deferred' } });
      expect(laterResponse.ok()).toBeTruthy();
      const later = (await laterResponse.json()).item.id;
      await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'chat'));
      await ensureSidebarOpen(page);
      const workspaceMarker = page.locator('#sidebar-active-workspace');
      await expect(workspaceMarker).toBeVisible();
      await expect(workspaceMarker).toHaveAttribute('title', /Acme/);
      await expect(workspaceMarker).toHaveAttribute('aria-label', /Acme/);
      await expect(workspaceMarker.locator('.sidebar-ws-marker.ws-color-blue')).toHaveText('🚀');
      await dragWorkspaceIcon(page, 6, width === 375, async () => {
        await expect(workspaceMarker).toHaveAttribute('title', /Acme/);
      }, true);
      const beforeSwipe = await page.evaluate(() => window.workspaceTicks.length);
      await dragWorkspaceIcon(page, -17, width === 375, async () => {
        await expect(workspaceMarker).toHaveAttribute('title', /Other workspace/);
        await expect.poll(() => new URL(page.url()).searchParams.get('ws')).toBe(scopeFor(otherRoot).workspaceKey);
        await expect(page.locator('#app-sidebar')).toBeVisible();
        expect(await page.evaluate(() => window.workspaceTicks.length)).toBe(beforeSwipe + 1);
      });
      await dragWorkspaceIcon(page, -17, width === 375, async () => {
        await expect(workspaceMarker).toHaveAttribute('title', /Other workspace/);
        expect(await page.evaluate(() => window.workspaceTicks.length)).toBe(beforeSwipe + 1);
      });
      await dragWorkspaceIcon(page, 17, width === 375, async () => {
        await expect(workspaceMarker).toHaveAttribute('title', /Acme/);
        await expect(page.locator('#app-sidebar')).toBeVisible();
        expect(await page.evaluate(() => window.workspaceTicks.length)).toBe(beforeSwipe + 2);
      });
      await workspaceMarker.getByRole('button').press('ArrowUp');
      await expect(workspaceMarker).toHaveAttribute('title', /Other workspace/);
      await workspaceMarker.getByRole('button').press('ArrowDown');
      await expect(workspaceMarker).toHaveAttribute('title', /Acme/);
      const menu = page.locator('cr-workspace-menu');
      await expect(menu).toBeHidden();
      const workspaceButton = workspaceMarker.getByRole('button');
      await expect(workspaceButton).toHaveAttribute('aria-haspopup', 'listbox');
      const iconHeight = (await workspaceMarker.boundingBox()).height;
      expect(iconHeight).toBeCloseTo((await page.locator('#sidebar-content-modes').boundingBox()).height, 0);
      if (width === 375) await dragWorkspaceIcon(page, 0, true, async () => {});
      else await workspaceButton.click();
      await expect(menu).toBeVisible();
      await expect(workspaceButton).toHaveAttribute('aria-expanded', 'true');
      await expect(menu.getByRole('option', { name: 'Acme', exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect(menu.getByRole('option', { name: 'Acme', exact: true }).locator('.sidebar-ws-marker')).toHaveText('🚀');
      const menuBounds = await menu.boundingBox();
      expect(menuBounds.x).toBeGreaterThanOrEqual(0);
      expect(menuBounds.x + menuBounds.width).toBeLessThanOrEqual(width);
      await menu.screenshot({ path: testInfo.outputPath('workspace-menu.png') });
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await expect(workspaceButton).toBeFocused();
      await expect(page.locator('#app-sidebar')).toBeVisible();
      await workspaceButton.press('ArrowUp');
      await expect(workspaceMarker).toHaveAttribute('title', /Other workspace/);
      await expect(menu).toBeHidden();
      await workspaceButton.press('ArrowDown');
      await expect(workspaceMarker).toHaveAttribute('title', /Acme/);
      await expect(menu).toBeHidden();
      await workspaceButton.press('Enter');
      await expect(menu).toBeVisible();
      await expect(menu.getByRole('option', { name: 'Acme', exact: true })).toBeFocused();
      await page.keyboard.press('ArrowDown');
      await expect(menu.getByRole('option', { name: 'Other workspace', exact: true })).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(workspaceMarker).toHaveAttribute('title', /Other workspace/);
      await expect(menu).toBeHidden();
      await workspaceButton.click();
      await expect(menu.getByRole('option', { name: 'Other workspace', exact: true })).toHaveAttribute('aria-selected', 'true');
      await menu.getByRole('option', { name: 'Acme', exact: true }).focus();
      await page.keyboard.press('Enter');
      await expect(workspaceMarker).toHaveAttribute('title', /Acme/);
      await expect(menu).toBeHidden();
      await workspaceButton.click();
      await expect(menu).toBeVisible();
      await page.locator('#sidebar-content-modes').getByRole('button', { name: 'Czaty', exact: true }).click();
      await expect(menu).toBeHidden();
      const choose = async (mode) => {
        await ensureSidebarOpen(page);
        await page.locator(`button[data-sidebar-content="${mode}"]`).click();
      };
      await choose('todo');
      const todo = page.locator('cr-todo-sidebar');
      await expect(page.locator('.tabs .tab[data-panel="todo"]')).toHaveCount(0);
      await expect(todo.locator('#todo-panel')).toBeVisible();
      await expect(todo.locator('#todo-tabs [data-tab="list"]')).toBeVisible();
      await expect(todo.locator('#todo-tabs [data-tab="watcher"]')).toBeVisible();
      await expect(todo.locator('#todo-tabs cr-segmented-control')).toBeVisible();
      await expect(todo.locator('#todo-tabs cr-segmented-control')).toHaveAttribute('scrollable', '');
      await expect(todo.locator('#todo-tabs [data-tab="deferred"] .cr-tab-count')).toHaveText('1');
      await expect(todo.locator('#todo-tabs [data-tab="deferred"]')).not.toContainText('(');
      await expect(todo.locator('#todo-tabs [data-tab="feedback"]')).toBeHidden();
      const badgeShape = await todo.locator('#todo-tabs [data-tab="deferred"] .cr-tab-count').evaluate((badge) => {
        const rect = badge.getBoundingClientRect();
        return { width: rect.width, height: rect.height, radius: Number.parseFloat(getComputedStyle(badge).borderRadius) };
      });
      expect(badgeShape.width).toBeCloseTo(badgeShape.height, 1);
      expect(badgeShape.radius).toBeGreaterThanOrEqual(badgeShape.height / 2);
      await todo.locator('#todo-tabs [data-tab="deferred"]').click();
      await expect(todo.locator(`#todo-deferred-list .todo-row[data-id="${later}"]`)).toBeVisible();
      await todo.locator('#todo-tabs [data-tab="watcher"]').click();
      await expect(todo.locator('#todo-watcher-panel')).toBeVisible();
      await todo.locator('#todo-tabs [data-tab="list"]').click();
      await expect(todo.locator(`.todo-row[data-id="${child}"]`)).toBeVisible();
      await todo.locator('.todo-sort-trigger').click();
      await page.locator('.todo-status-filter-panel:visible [data-sort-mode="activity"]').click();
      await expect(todo.locator('.todo-sort-trigger')).toHaveClass(/todo-sort-trigger--active/);
      await todo.locator('.todo-sort-trigger').click();
      await page.locator('.todo-status-filter-panel:visible [data-sort-mode="manual"]').click();
      await todo.locator('.todo-status-filter-trigger:not(.todo-sort-trigger)').click();
      await expect(page.locator('.todo-status-filter-panel:visible')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.todo-status-filter-panel:visible')).toHaveCount(0);
      await expect(todo).toBeVisible();
      await todo.locator(`.todo-row[data-id="${parent}"] .todo-row-menu`).click();
      const rowMenu = page.locator('.todo-row-menu-panel:visible');
      await expect(rowMenu.getByRole('menuitem').first()).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(rowMenu).toHaveCount(0);
      await expect(todo).toBeVisible();
      await todo.locator(`.todo-row[data-id="${parent}"] .todo-row-toggle`).click();
      await expect(todo.locator(`.todo-row[data-id="${child}"]`)).toHaveCount(0);
      await expect(page.locator('#chat-panel')).toHaveClass(/active/);
      await todo.screenshot({ path: testInfo.outputPath('todo-sidebar.png') });
      await choose('files');
      const files = page.locator('cr-files-sidebar');
      await expect(files.locator('[data-path="guide"]')).toBeVisible();
      await files.locator('[data-path="guide"] > .files-tree-row').click();
      await expect(files.locator('[data-path="guide/example.md"]')).toBeVisible();
      await page.locator('#sidebar-search-btn').click();
      await page.locator('#sidebar-search input').fill('example');
      await expect(files.locator('[data-path="root.txt"]')).toHaveCount(0);
      await expect(files.locator('[data-path="guide/example.md"]')).toBeVisible();
      await page.locator('#sidebar-search input').press('Escape');
      await files.locator('[data-path="guide/example.md"] > .files-tree-row').click();
      await expect(page).toHaveURL(/\/files\?.*path=guide/);
      await expect(page.locator('#files-preview-content')).toContainText('File preview from sidebar');
      if (width === 375) await expect(page.locator('#app-sidebar')).toBeHidden();
      await choose('todo');
      await expect(todo.locator(`.todo-row[data-id="${child}"]`)).toHaveCount(0);
      await page.locator('#sidebar-search-btn').click();
      await todo.locator('.todo-search cr-bar-input input').fill('Sidebar child');
      await expect(todo.locator(`.todo-row[data-id="${child}"]`)).toBeVisible();
      await expect(todo.locator(`.todo-row[data-id="${parent}"]`)).toBeVisible();
      await todo.locator(`.todo-row[data-id="${child}"] .todo-row-main`).click();
      await expect(page.locator('.todo-editor-dialog[open]')).toBeVisible();
      await expect(page.locator('.todo-editor-dialog .todo-item-title textarea')).toHaveValue('Sidebar child');
      await page.locator('.todo-editor-dialog').evaluate((dialog) => dialog.hide());
      if (width === 375) await page.locator('#sidebar-close-btn').click();
      await page.locator('.tab[data-panel="chat"]').click();
      await choose('files');
      await expect(files.locator('[data-path="guide/example.md"]')).toBeVisible();
      const header = await page.locator('.sidebar-head').evaluate((element) => ({ width: element.clientWidth, scroll: element.scrollWidth }));
      expect(header.scroll).toBeLessThanOrEqual(header.width + 1);
      const labels = await page.locator('#sidebar-content-modes button').evaluateAll((buttons) => buttons.every((button) => button.scrollWidth <= button.clientWidth + 1));
      expect(labels).toBe(true);
      for (const label of ['Czaty', 'Todo', 'Pliki', 'Dokumentacja', 'Ustawienia']) {
        const option = page.locator('#sidebar-content-modes').getByRole('button', { name: label, exact: true });
        await expect(option).toHaveAttribute('title', label);
        await expect(option.locator('.mdi[aria-hidden="true"]')).toBeVisible();
      }
      const sameRow = await page.locator('.sidebar-head').evaluate((element) => {
        const controls = [...element.querySelectorAll('#sidebar-active-workspace, #sidebar-content-modes, .sidebar-head-actions button')]
          .filter((control) => control.getBoundingClientRect().width > 0)
          .map((control) => control.getBoundingClientRect());
        return Math.max(...controls.map((rect) => rect.top)) < Math.min(...controls.map((rect) => rect.bottom));
      });
      expect(sameRow).toBe(true);
      await page.locator('.sidebar-head').screenshot({ path: testInfo.outputPath('resource-switcher.png') });
      await page.reload();
      await ensureSidebarOpen(page);
      await expect(page.locator('#sidebar-content-modes')).toHaveAttribute('value', 'files');
      await expect(files.locator('[data-path="root.txt"]')).toBeVisible();
      const settingsButton = page.locator('#sidebar-content-modes #header-settings-btn');
      await expect(settingsButton).toBeVisible();
      await settingsButton.click();
      await expect(page.locator('#settings-panel')).toHaveClass(/active/);
      await expect(settingsButton).toHaveClass(/is-active/);
      await expect(page.locator('#sidebar-content-modes')).toBeVisible();
      await expect(page.locator('#sidebar-content-modes')).toHaveAttribute('value', 'settings');
      await expect(settingsButton).toHaveAttribute('aria-pressed', 'true');
      const settingsSearchFits = await page.locator('#sidebar-settings-search').evaluate((element) => {
        const input = element.getBoundingClientRect();
        const aside = element.closest('#app-sidebar').getBoundingClientRect();
        return input.left >= aside.left && input.right <= aside.right;
      });
      expect(settingsSearchFits).toBe(true);
      await page.locator('.sidebar-head').screenshot({ path: testInfo.outputPath('settings-switcher.png') });
      await page.reload();
      await ensureSidebarOpen(page);
      await expect(page.locator('#sidebar-content-modes')).toHaveAttribute('value', 'settings');
      await choose('files');
      await expect(page.locator('#chat-panel')).toHaveClass(/active/);
      await expect(page.locator('#sidebar-content-modes')).toHaveAttribute('value', 'files');
      const other = scopeFor(otherRoot);
      await page.goto(buildScopedPanelPath(other.workspaceKey, other.folderKey, 'chat'));
      await ensureSidebarOpen(page);
      await expect(workspaceMarker).toHaveAttribute('title', /Other workspace/);
      await expect(workspaceMarker.locator('.sidebar-ws-marker.ws-color-green')).toBeVisible();
      await expect(workspaceMarker).not.toContainText('🚀');
      await expect(files.locator('[data-path="other.txt"]')).toBeVisible();
      await expect(files.locator('[data-path="root.txt"]')).toHaveCount(0);
      await choose('todo');
      await expect(todo.locator(`.todo-row[data-id="${parent}"]`)).toHaveCount(0);
      await expect(todo.locator('.todo-empty')).toBeVisible();
      const deepLink = `${buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'todo')}&todo=${child}`;
      await page.goto(deepLink);
      await expect(page.locator('#sidebar-content-modes')).toHaveAttribute('value', 'todo');
      await expect(todo.locator('#todo-panel')).toBeVisible();
      await expect(page.locator('#chat-panel')).toHaveClass(/active/);
      await expect(page.locator('.todo-editor-dialog[open] .todo-item-title textarea')).toHaveValue('Sidebar child');
      await page.locator('.todo-editor-dialog').evaluate((dialog) => dialog.hide());
      await page.reload();
      await expect(todo.locator('#todo-panel')).toBeVisible();
      await expect(page.locator('.todo-editor-dialog[open] .todo-item-title textarea')).toHaveValue('Sidebar child');
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(otherRoot, { recursive: true, force: true });
    }
  });
}

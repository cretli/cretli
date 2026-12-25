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

test.describe('one-handed sidebar gestures', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('drawers open from beside the screen edge and lists pull down to the thumb', async ({ page }) => {
    await ensureAuthenticatedPage(page);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-reach-'));
    try {
      expect((await page.request.patch('/api/settings', { headers: await cretliCsrfHeaders(page.request), data: {
        firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder',
      } })).ok()).toBeTruthy();
      await page.reload();
      await ensureSidebarOpen(page);
      const drawer = page.locator('#app-sidebar');
      const menu = page.locator('#sidebar-workspace-menu');
      const list = page.locator('#sidebar-chat-body');
      const session = await page.context().newCDPSession(page);
      const drag = async (points) => {
        for (const [i, [x, y]] of points.entries()) {
          await session.send('Input.dispatchTouchEvent', { type: i ? 'touchMove' : 'touchStart', touchPoints: [{ x, y }] });
        }
        await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      };
      const across = (from, to, y = 420) => [0, 1, 2, 3, 4, 5].map((i) => [from + (to - from) * i / 5, y]);
      const down = (from, to) => [0, 1, 2, 3, 4, 5].map((i) => [200, from + (to - from) * i / 5]);
      const reach = (target) => target.evaluate((el) => parseFloat(getComputedStyle(el, '::before').height));

      await drag(across(330, 20));
      await expect(drawer).toBeHidden();
      await drag(across(150, 380));
      await expect(drawer).toBeHidden();
      await drag([[45, 300], [46, 340], [48, 400], [50, 470]]);
      await expect(drawer).toBeHidden();
      await drag(across(45, 330));
      await expect(drawer).toBeVisible();
      // Pulling is ignored on purpose until the drawer has finished sliding in.
      await expect(page.locator('body')).not.toHaveClass(/sidebar-swip/);

      await drag(down(250, 500));
      expect(await reach(list)).toBeGreaterThan(200);
      const pulled = await reach(list);
      await drag(down(500, 400));
      expect(await reach(list)).toBeLessThan(pulled - 60);
      await drag(down(700, 200));
      expect(await reach(list)).toBe(0);
      await drag(down(200, 830));
      const { height } = await list.boundingBox();
      expect(await reach(list)).toBeLessThanOrEqual(Math.ceil(height * 0.55));

      await drag(across(40, 330));
      await expect(menu).toBeVisible();
      await expect(drawer).toHaveJSProperty('inert', true);
      await drag(down(300, 520));
      expect(await reach(menu)).toBeGreaterThan(150);
      await session.detach();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

for (const width of [1440, 375]) {
  test(`workspace menu layout and visibility controls at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    await ensureAuthenticatedPage(page);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-picker-'));
    try {
      const headers = await cretliCsrfHeaders(page.request);
      expect((await page.request.patch('/api/settings', { headers, data: {
        firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder',
      } })).ok()).toBeTruthy();
      const { workspaces } = await (await page.request.get('/api/workspaces?refresh=1')).json();
      const project = workspaces.find(row => row.folders?.some(folder => folder.resolvedPath === root));
      const folder = project.folders.find(row => row.resolvedPath === root);
      await page.goto(buildScopedPanelPath(project.workspaceKey, folder.folderKey, 'chat'));
      await ensureSidebarOpen(page);
      const marker = page.locator('#sidebar-active-workspace');
      const menu = page.locator('#sidebar-workspace-menu');
      await marker.click();
      await expect(menu).toBeVisible();
      const drawer = page.locator('#app-sidebar');
      await menu.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
      const bounds = await menu.boundingBox();
      const parent = await drawer.boundingBox();
      expect(bounds.x).toBeCloseTo(parent.x, 0);
      expect(bounds.y).toBeCloseTo(parent.y, 0);
      expect(bounds.height).toBeCloseTo(parent.height, 0);
      expect(Math.abs(bounds.width - parent.width)).toBeLessThanOrEqual(1);
      await expect(menu.getByRole('heading')).toBeVisible();
      await expect(drawer).toHaveJSProperty('inert', true);
      await menu.locator('.workspace-back').click();
      await expect(menu).toBeHidden();
      await expect(drawer).toHaveJSProperty('inert', false);
      await expect(marker.getByRole('button')).toBeFocused();
      await marker.click();
      if (width === 375) {
        await menu.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
        const session = await page.context().newCDPSession(page);
        const drag = async xs => {
          for (const [i, x] of xs.entries()) {
            await session.send('Input.dispatchTouchEvent', {
              type: i === 0 ? 'touchStart' : 'touchMove', touchPoints: [{ x, y: 280 }],
            });
          }
          await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        };
        const left = [300, 240, 160, 80, 20];
        const right = [5, 65, 145, 215, 285];
        await drag(left);
        await expect(menu).toBeHidden({ timeout: 3000 });
        await expect(drawer).toBeVisible();
        await drag([5, 65, 110, 50, 6]);
        await expect(menu).toBeHidden({ timeout: 3000 });
        await expect(drawer).toHaveJSProperty('inert', false);
        await expect(drawer).toBeVisible();
        await drag(left);
        await expect(drawer).toBeHidden({ timeout: 3000 });
        await drag(right);
        await drag(right);
        await expect(drawer).toHaveJSProperty('inert', true, { timeout: 3000 });
        await expect(menu).toBeVisible();
        await drag(left);
        await expect(menu).toBeHidden({ timeout: 3000 });
        await expect(drawer).toBeVisible();
        await drag(right);
        await expect(drawer).toHaveJSProperty('inert', true, { timeout: 3000 });
        await page.mouse.click(width - 5, 280);
        await expect(menu).toBeHidden({ timeout: 3000 });
        await expect(drawer).toBeVisible();
        await session.detach();
        await marker.click();
      }
      expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
      const checkCounts = async () => {
        const edges = await menu.locator('.cr-menu-count').evaluateAll(nodes =>
          nodes.map(node => node.getBoundingClientRect().right));
        expect(edges.length).toBeGreaterThan(1);
        expect(Math.max(...edges) - Math.min(...edges)).toBeLessThan(1);
      };
      await checkCounts();
      expect((await menu.locator('.cr-menu-row').first().boundingBox()).height).toBeLessThan((await marker.boundingBox()).height);
      const boxes = menu.locator('cr-checkbox');
      await expect(boxes).toHaveCount(0);
      await menu.getByRole('option').nth(1).click();
      await expect(menu).toBeHidden();
      await expect(drawer).toBeVisible();
      await expect(marker).toHaveAttribute('data-scope', 'workspace');
      await marker.click();
      const star = menu.locator('.workspace-star').first();
      await star.click();
      await expect(star).toHaveAttribute('aria-pressed', 'true');
      await menu.locator('button:has(.mdi-eye-outline)').click();
      await expect(boxes.first()).toBeVisible();
      await checkCounts();
      await boxes.first().click();
      await expect(boxes.first()).toHaveJSProperty('checked', false);
      const eye = menu.locator('button:has(.mdi-eye-outline)');
      const filter = menu.locator('button:has(.mdi-filter-outline)');
      const sort = menu.locator('button:has(.mdi-sort)');
      await eye.click();
      await filter.click();
      await sort.click();
      const order = await sort.getAttribute('aria-label');
      await page.reload();
      await expect(marker).toHaveAttribute('title', /Shift/);
      await page.keyboard.press('Control+Shift+Space');
      await expect(menu).toBeVisible();
      await expect(menu.locator('cr-bar-input input')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(menu).toBeHidden();
      await page.locator('#header-menu-btn').focus();
      await page.keyboard.press('Control+Shift+Space');
      await expect(menu).toBeVisible();
      await expect(marker).toBeVisible();
      await expect(filter).toHaveAttribute('aria-pressed', 'true');
      await expect(sort).toHaveAttribute('aria-label', order);
      await expect(boxes).toHaveCount(0);
      await menu.locator('button:has(.mdi-eye-outline)').click();
      await expect(boxes.first()).toHaveJSProperty('checked', false);
      await boxes.first().click();
      await expect(boxes.first()).toHaveJSProperty('checked', true);
      await eye.click();
      await expect(filter).toHaveAttribute('aria-pressed', 'true');

      await expect(star).toHaveAttribute('aria-pressed', 'true');
      await star.click();
      await expect(star).toHaveAttribute('aria-pressed', 'false');

      // Exercise the real popup with a long list without registering dozens of folders.
      await menu.evaluate(async picker => {
        picker.close();
        picker.items = Array.from({ length: 80 }, (_, i) => ({
          label: 'Project ' + i, value: String(i), visible: true, chatCount: i, working: i === 72,
        }));
        picker.value = '72';
        await picker.show(picker.trigger);
      });
      const selected = menu.locator('[aria-selected="true"]');
      await expect.poll(() => menu.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await expect(selected.locator('.workspace-working')).toBeVisible();
      const tall = await menu.boundingBox();
      expect(tall.height).toBeGreaterThan(320);
      expect(tall.y + tall.height).toBeLessThanOrEqual(901);
      const row = await selected.boundingBox();
      const tools = await menu.locator('.workspace-menu-tools').boundingBox();
      expect(row.y).toBeGreaterThanOrEqual(tools.y + tools.height);
      expect(row.y + row.height).toBeLessThanOrEqual(tall.y + tall.height);
      for (let i = 0; i < 3; i++) await sort.click();
      const first = menu.getByRole('option').first();
      await expect(first).toHaveAttribute('data-value', '79');
      await sort.click();
      await expect(first).toHaveAttribute('data-value', '0');
      await menu.locator('.workspace-choice').nth(4).locator('.workspace-star').click();
      await expect(first).toHaveAttribute('data-value', '4');
      await star.click();
      await expect(first).toHaveAttribute('data-value', '0');
      await page.setViewportSize({ width, height: 360 });
      await expect.poll(async () => {
        const rect = await menu.boundingBox();
        return rect.y + rect.height;
      }).toBeLessThanOrEqual(361);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  test(`sidebar Todo and Files share the workspace, open resources and preserve their trees at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => {
      localStorage.setItem('cretli-lang', 'pl');
      localStorage.setItem('cretli-haptics', '1');
      localStorage.setItem('cretli-sidebar-only-active-workspace', '1');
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
      // Mouse release below the drag threshold activates the picker.
      if (width !== 375) await page.locator('#sidebar-workspace-menu .workspace-back').click({ timeout: 3000 });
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
      // The menu slides in from the left edge; measure it once it has settled.
      await expect.poll(async () => (await menu.boundingBox()).x).toBeGreaterThanOrEqual(0);
      const menuBounds = await menu.boundingBox();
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
      await expect(menu.locator('cr-bar-input input')).toBeFocused();
      await menu.getByRole('option', { name: 'Acme', exact: true }).focus();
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
      await menu.locator('.workspace-back').click();
      await expect(menu).toBeHidden();
      const choose = async (mode) => {
        await ensureSidebarOpen(page);
        await page.locator(`button[data-sidebar-content="${mode}"]`).click();
      };
      await choose('todo');
      const todo = page.locator('cr-todo-sidebar');
      await expect(page.locator('.tabs .tab[data-panel="todo"]')).toHaveCount(0);
      await expect(todo.locator('#todo-panel')).toBeVisible();
      await expect(page.locator('#sidebar-mode-bar #todo-tabs [data-tab="list"]')).toBeVisible();
      await expect(page.locator('#sidebar-mode-bar #todo-tabs [data-tab="watcher"]')).toBeVisible();
      await expect(page.locator('#sidebar-mode-bar #todo-tabs cr-segmented-control')).toBeVisible();
      await expect(page.locator('#sidebar-mode-bar #todo-tabs cr-segmented-control')).toHaveAttribute('scrollable', '');
      await expect(page.locator('#sidebar-mode-bar #todo-tabs [data-tab="deferred"] .cr-tab-count')).toHaveText('1');
      await expect(page.locator('#sidebar-mode-bar #todo-tabs [data-tab="deferred"]')).not.toContainText('(');
      await expect(page.locator('#sidebar-mode-bar #todo-tabs [data-tab="feedback"]')).toBeHidden();
      const badgeShape = await page.locator('#sidebar-mode-bar #todo-tabs [data-tab="deferred"] .cr-tab-count').evaluate((badge) => {
        const rect = badge.getBoundingClientRect();
        return { width: rect.width, height: rect.height, radius: Number.parseFloat(getComputedStyle(badge).borderRadius) };
      });
      // The mode bar pads the counter into a compact pill: never narrower than tall, never stretched.
      expect(badgeShape.width).toBeGreaterThanOrEqual(badgeShape.height);
      expect(badgeShape.width).toBeLessThan(badgeShape.height * 1.5);
      expect(badgeShape.radius).toBeGreaterThanOrEqual(badgeShape.height / 2);
      await page.locator('#sidebar-mode-bar #todo-tabs [data-tab="deferred"]').click();
      await expect(todo.locator(`#todo-deferred-list .todo-row[data-id="${later}"]`)).toBeVisible();
      await page.locator('#sidebar-mode-bar #todo-tabs [data-tab="watcher"]').click();
      await expect(todo.locator('#todo-watcher-panel')).toBeVisible();
      await page.locator('#sidebar-mode-bar #todo-tabs [data-tab="list"]').click();
      await expect(todo.locator(`.todo-row[data-id="${child}"]`)).toBeVisible();
      const filterButton = page.locator('#sidebar-todo-filter-btn');
      const filterMenu = page.locator('.todo-mode-menu');
      await expect(filterButton).not.toHaveClass(/is-active/);
      await filterButton.click();
      await expect(filterMenu).toBeVisible();
      await filterMenu.locator('[data-value="sort:activity"]').click();
      await expect(filterButton).toHaveClass(/is-active/);
      await filterMenu.locator('[data-value="sort:manual"]').click();
      await expect(filterButton).not.toHaveClass(/is-active/);
      await page.keyboard.press('Escape');
      await expect(filterMenu).toBeHidden();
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

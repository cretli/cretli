import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen, createChatViaApi, deleteChatViaApi } from './chat-e2e-helpers.js';
import { buildScopedPanelPath } from './spa-route-helpers.js';

test.use({ serviceWorkers: 'block' });

for (const width of [390, 1280]) {
  test(`panel visuals at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => localStorage.setItem('cretli-lang', 'pl'));
    await ensureMockNewChatEnvironment(page);
    const { workspaces } = await (await page.request.get('/api/workspaces')).json();
    const workspace = workspaces.find(row => row.workspaceKey && row.folders?.[0]?.folderKey);
    const { workspaceKey, folders: [{ folderKey }] } = workspace;
    const chat = await createChatViaApi(page.request, {
      title: 'Example', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
    });
    try {
      await page.route(/\/api\/todos\?/, route => route.fulfill({
        json: { ok: true, rev: 'visual', items: [{
          id: 'task-1', status: 'idea', listSlim: true, workspaceFolder: process.cwd(),
          title: 'Sprawdź układ panelu i czytelność przycisków na małym ekranie',
        }] },
      }));
      // Preserve coverage of both sidebar modes regardless of the previous test's route.
      const mode = width === 390 ? 'chats' : 'files';
      await page.goto(buildScopedPanelPath(workspaceKey, folderKey, mode === 'chats' ? 'chat' : mode));
      await page.waitForFunction(() => window.__crAppBootReady === true);
      await ensureSidebarOpen(page);
      await expect(page.locator('#sidebar-active-workspace')).toBeVisible({ timeout: 5000 });
      const tab = page.locator(`#sidebar-content-modes [value="${mode}"]`);
      if (await tab.getAttribute('aria-pressed') !== 'true') await tab.click();
      await expect(tab).toHaveAttribute('aria-pressed', 'true');
      const reference = page.locator('#sidebar-content-modes .strip');
      const height = (await reference.boundingBox()).height;
      expect(height).toBeGreaterThan(24);
      const capture = async (name, selector, target = selector) => {
        const node = page.locator(selector).first();
        await expect(node).toBeVisible({ timeout: 5000 });
        for (const theme of ['dark', 'light']) {
          await page.locator('#theme-gallery').evaluate((el, id) => el.choose(id), 'cretli-' + theme);
          await expect.poll(() => page.evaluate(() => document.body.classList.contains('theme-light'))).toBe(theme === 'light');
          const file = name + '-' + width + '-' + theme + '.png';
          await node.screenshot({ animations: 'disabled', path: testInfo.outputPath(file) });
          expect.soft(await node.evaluate(el => el.scrollWidth - el.clientWidth), file).toBeLessThanOrEqual(1);
          const controls = node.locator('cr-bar-button:visible,cr-icon-button:visible,cr-bar-select:visible,.chat-bar-trigger:visible,#git-worktrees-filter-toggle:visible,#git-worktrees-search-toggle:visible,.send-keys-input:visible,.send-keys-btn:visible');
          for (const h of await controls.evaluateAll(els => els.map(el => el.getBoundingClientRect().height))) {
            expect.soft(h, file).toBeCloseTo(height, 1);
          }
          // Compare stable regions only. Paths, status indicators and session names vary per run.
          await expect(page.locator(target).first()).toHaveScreenshot(file, { maxDiffPixelRatio: 0.005, timeout: 4000 });
        }
      };
      await capture('sidebar', '#sidebar-content-modes .strip');
      await page.locator('#sidebar-search-btn').click();
      await capture('search', '#sidebar-search-row');
      await page.locator('#sidebar-search-btn').click();
      await page.locator('#sidebar-content-modes [value=todo]').click();
      await capture('todo-card', '#sidebar-todo-body .todo-row');
      await page.locator('#sidebar-todo-new-btn').click();
      await capture('todo', '#todo-new-modal cr-dialog');
      await page.locator('#todo-new-cancel-btn').click();
      await page.locator('#sidebar-content-modes [value=chats]').click();
      await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chat.id}"]:visible`).first().click();
      await expect(page.locator('.chat-tab-pane.active')).toBeVisible();
      await capture('chat', '.chat-fullscreen-bar', '#chat-toolbar-more-btn');
      const closeSidebar = page.locator('body.sidebar-open:not(.sidebar-docked) #sidebar-close-btn');
      if (await closeSidebar.isVisible()) await closeSidebar.click();
      const input = '.chat-tab-pane.active .send-keys-input';
      const draft = page.locator(input).first();
      await expect(draft).toBeVisible({ timeout: 4000 });
      await draft.click({ position: { x: 8, y: 8 }, timeout: 5000 });
      await draft.fill('Sprawdź układ');
      await draft.blur();
      await capture('composer', '.chat-tab-pane.active .chat-send-bar', '.chat-tab-pane.active .send-keys-wrap');
      await draft.fill('');
      const targets = {
        files: '#files-settings-btn', git: '#git-refresh-btn', 'git/worktrees': '#git-worktrees-toolbar',
        terminal: '#terminal-copy-btn', browser: '.browser-toolbar-actions', settings: '#theme-gallery .field',
      };
      for (const [panel, target] of Object.entries(targets)) {
        const path = buildScopedPanelPath(workspaceKey, folderKey, panel, panel === 'settings' ? 'interface' : undefined);
        await page.evaluate(url => {
          history.pushState({}, '', url);
          dispatchEvent(new PopStateEvent('popstate'));
        }, path);
        await expect(page.locator(target).first()).toBeVisible({ timeout: 5000 });
        await capture(panel.replace('/', '-'), panel === 'settings' ? '#theme-gallery .field' : '#' + panel.split('/')[0] + '-panel.active .panel-toolbar', target);
      }
    } finally {
      await deleteChatViaApi(page.request, chat.id);
    }
  });
}

import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

test.use({ serviceWorkers: 'block' });

for (const grouped of [true, false]) {
  test(`all-project Todo paints in frames and opens scoped detail (grouped=${grouped})`, async ({ page }) => {
    await page.addInitScript((grouped) => {
      localStorage.setItem('cretli-sidebar-group-by-workspace', grouped ? '1' : '0');
      localStorage.setItem('cretli-sidebar-only-active-workspace', '0');
      localStorage.setItem('cretli-sidebar-content', 'chats');
      new MutationObserver((_, observer) => {
        const list = document.querySelector('#sidebar-todo-body');
        const count = list?.querySelectorAll('.todo-row').length;
        if (count) {
          list.dataset.firstPaint = String(count);
          observer.disconnect();
        }
      }).observe(document, { childList: true, subtree: true });
    }, grouped);
    const items = Array.from({ length: 360 }, (_, i) => ({
      id: `task-${i}`, status: 'idea', title: `Task ${i}`, listSlim: true,
      workspaceFolder: i < 180 ? '/alpha' : '/beta',
    }));
    await page.route(/\/api\/todos\?.*scope=all/, (route) => route.fulfill({
      json: { ok: true, scope: 'all', rev: 'test-list', items },
    }));
    await page.route('**/api/todos/task-359?*', (route) => {
      expect(new URL(route.request().url()).searchParams.get('workspaceFolder')).toBe('/beta');
      return route.fulfill({ json: { ok: true, item: { ...items[359], listSlim: false, title: 'Full task' } } });
    });
    await page.route('**/api/sidebar-layout*', (route) => route.fulfill({
      json: { ok: true, prefs: { groupByWorkspace: grouped, sidebarContent: 'chats' } },
    }));
    await ensureMockNewChatEnvironment(page);
    await ensureSidebarOpen(page);
    await page.locator('button[data-sidebar-content="todo"]').click();
    const list = page.locator('#sidebar-todo-body');
    await expect(list.locator('.todo-row')).toHaveCount(items.length);
    const first = Number(await list.getAttribute('data-first-paint'));
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(items.length);
    await expect(list.locator('.todo-ws-header')).toHaveCount(grouped ? 2 : 0);
    if (grouped) {
      await list.locator('.todo-ws-header').first().click();
      await expect(list.locator('.todo-row')).toHaveCount(180);
      await list.locator('.todo-ws-header').first().click();
      await expect(list.locator('.todo-row')).toHaveCount(items.length);
    }
    await list.locator('[data-id="task-359"] .todo-row-main').click();
    await expect(page.locator('.todo-editor-dialog[open] .todo-item-title textarea')).toHaveValue('Full task');
  });
}

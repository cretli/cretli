import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { buildScopedPanelPath, cretliCsrfHeaders } from './spa-route-helpers.js';

test.use({ serviceWorkers: 'block' });

for (const width of [1440, 390]) {
  test(`opening a task from a chat leaves the sidebar closed at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await page.addInitScript(() => localStorage.setItem('cretli-sidebar-only-active-workspace', '1'));
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-todo-open-'));
    try {
      await ensureAuthenticatedPage(page);
      const headers = await cretliCsrfHeaders(page.request);
      expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
      const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
      const workspace = all.workspaces.find((row) => row.folders?.some((folder) => folder.resolvedPath === root));
      const folder = workspace.folders.find((row) => row.resolvedPath === root);
      const query = `?workspaceFolder=${encodeURIComponent(root)}`;
      const created = await page.request.post(`/api/todos${query}`, { headers, data: { title: 'Task from chat', status: 'idea' } });
      const id = (await created.json()).item.id;
      await page.goto(buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'chat'));
      await expect(page.locator('#chat-panel')).toHaveClass(/active/);
      const sidebar = page.locator('#app-sidebar');
      if (await sidebar.isVisible()) await page.locator('#sidebar-close-btn').click();
      await expect(sidebar).toBeHidden();

      await page.evaluate((todoId) => document.dispatchEvent(new CustomEvent('cretli-open-todo', { detail: { todoId } })), id);
      const title = page.locator('.todo-editor-dialog[open] .todo-item-title textarea');
      await expect(title).toHaveValue('Task from chat');
      await expect(sidebar).toBeHidden();
      await page.screenshot({ path: testInfo.outputPath('task-over-chat.png') });

      // Two saves in a row: the second fails when the editor keeps the old revision.
      for (const next of ['First edit', 'Second edit']) {
        await title.fill(next);
        await title.blur();
        await expect.poll(async () => (await (await page.request.get(`/api/todos/${id}${query}`)).json()).item?.title).toBe(next);
        await expect(title).toHaveValue(next);
      }
      await page.locator('.todo-editor-dialog').evaluate((dialog) => dialog.hide());
      await expect(page.locator('#chat-panel')).toHaveClass(/active/);
      await expect(sidebar).toBeHidden();
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}

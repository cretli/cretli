import { test, expect } from '@playwright/test';
import { cretliCsrfHeaders, createChatViaApi, deleteChatViaApi, ensureAuthenticatedPage, ensureSidebarOpen } from './chat-e2e-helpers.js';
import { buildScopedPanelPath, ensureScopedRouteContext, projectRoot } from './spa-route-helpers.js';

test.use({ serviceWorkers: 'block' });
// `sdk` with a dummy CURSOR_API_KEY creates chats without an external harness; no turn is ever sent.

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  test(`scheduled wake-ups: list, new time, chat mark, archive warning and cancel at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await ensureAuthenticatedPage(page);
    const scope = await ensureScopedRouteContext(page.request);
    const chat = await createChatViaApi(page.request, { title: `Scheduled ${viewport.width}`, workspaceFolder: projectRoot });
    const post = async (url, data) => page.request.post(url, { headers: await cretliCsrfHeaders(page.request), data });
    try {
      const made = await post('/api/wakeups/condition-check', {
        workspaceFolder: projectRoot,
        at: new Date(Date.now() + 5 * 86400_000).toISOString(),
        action: { type: 'resume_chat', chatId: chat.id },
        title: `Check results ${viewport.width}`,
        brief: 'Compare the results with the last run.',
      });
      expect(made.status(), await made.text()).toBe(201);
      const id = (await made.json()).item.id;

      await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'scheduled'));
      const row = page.locator(`cr-scheduled-panel li[data-scheduled-id="${id}"]`);
      await expect(row).toContainText(`Check results ${viewport.width}`);
      await expect(row).toContainText(`Scheduled ${viewport.width}`);
      await page.screenshot({ path: testInfo.outputPath('list.png') });

      // Another client changes the project icon: this open window follows without a reload.
      const setIcon = async (icon) => {
        const settings = await (await page.request.get('/api/settings')).json();
        const list = (await (await page.request.get('/api/workspaces')).json()).workspaces;
        const project = list.find((item) => (item.folders || []).some((folder) => folder.resolvedPath === projectRoot)) || list[0];
        const key = project.id || project.sidebarKey;
        const response = await page.request.patch('/api/settings', {
          headers: await cretliCsrfHeaders(page.request),
          data: { workspaceSidebarConfig: { ...settings.workspaceSidebarConfig, [key]: { ...settings.workspaceSidebarConfig?.[key], icon } } },
        });
        expect(response.ok(), await response.text()).toBe(true);
      };
      await setIcon('🦊');
      await expect(row.locator('.sidebar-ws-marker')).toHaveText('🦊');
      await setIcon('🐙');
      await expect(row.locator('.sidebar-ws-marker')).toHaveText('🐙');
      await page.screenshot({ path: testInfo.outputPath('project-icon.png') });
      const choose = async (name) => {
        await row.locator('[data-scheduled-menu]').click();
        await page.locator('#scheduled-row-menu').getByRole('menuitem', { name }).click();
      };
      await row.locator('[data-scheduled-menu]').click();
      await expect(page.locator('#scheduled-row-menu')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('menu.png') });
      await page.keyboard.press('Escape');
      await choose('Change time');
      const dialog = page.locator('cr-scheduled-panel cr-dialog[open]');
      const input = dialog.locator('input[type="datetime-local"]');
      await expect(input).toHaveValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
      await page.screenshot({ path: testInfo.outputPath('dialog.png') });
      await dialog.locator('[data-preset="tomorrow"]').click();
      await expect(input).toHaveValue(/T09:00$/);
      const target = new Date(Date.now() + 9 * 86400_000);
      const two = (value) => String(value).padStart(2, '0');
      const local = `${target.getFullYear()}-${two(target.getMonth() + 1)}-${two(target.getDate())}T09:30`;
      await input.fill(local);
      await dialog.getByRole('button', { name: 'Save' }).click();
      await expect(dialog).toBeHidden();
      const listed = await (await page.request.get('/api/wakeups/scheduled?view=pending')).json();
      expect(listed.items.find((item) => item.id === id).dueAt).toBe(new Date(local).toISOString());

      await page.goto(`/?panel=chat&chat=${chat.id}`);
      await ensureSidebarOpen(page);
      const item = page.locator(`li.sidebar-chat-item[data-chat-id="${chat.id}"]`).first();
      await expect(item.locator('.sidebar-chat-item-wakeup-badge')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('sidebar.png') });
      await item.hover();
      await item.locator('.sidebar-chat-archive-btn').first().click();
      const warning = page.getByText('The wake-up cannot run while the chat is archived.');
      await expect(warning).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('warning.png') });
      await page.getByRole('button', { name: 'Cancel', exact: true }).last().click();
      await expect(item).toBeVisible();

      await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'scheduled'));
      await choose('Cancel wake-up');
      await page.locator('cr-dialog[open]').getByRole('button', { name: 'Cancel wake-up' }).click();
      await expect(page.locator('cr-scheduled-panel .scheduled-history')).toBeVisible();
      await expect(row).toBeHidden();
    } finally {
      await deleteChatViaApi(page.request, chat.id);
    }
  });
}

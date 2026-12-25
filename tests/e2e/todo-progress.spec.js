import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { buildScopedPanelPath, cretliCsrfHeaders } from './spa-route-helpers.js';

test.use({ serviceWorkers: 'block' });

for (const width of [1440, 390]) {
  test.describe(`progress at ${width}px`, () => {
    test.use({ hasTouch: width === 390 });
    test(`task opens on progress at ${width}px`, async ({ page }, testInfo) => {
      await page.addInitScript(() => localStorage.setItem('cretli-lang', 'pl'));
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
        const created = await page.request.post(`/api/todos${query}`, { headers, data: { title: 'Create an avatar with custom colours and accessories', status: 'idea' } });
        const id = (await created.json()).item.id;
        for (const [title, status] of [['First step', 'done'], ['Add colour selection and persist user preferences', 'doing'], ['Build an editor with live preview, colour selection and automatic saving', 'ready']]) {
          const response = await page.request.post(`/api/todos${query}`, { headers, data: { title, status, parentId: id } });
          expect(response.ok()).toBeTruthy();
        }
        await page.goto(buildScopedPanelPath(workspace.workspaceKey, folder.folderKey, 'chat'));
        await expect(page.locator('#chat-panel')).toHaveClass(/active/);
        const sidebar = page.locator('#app-sidebar');
        if (await sidebar.isVisible()) await page.locator('#sidebar-close-btn').click();
        await expect(sidebar).toBeHidden();

        await page.evaluate((todoId) => document.dispatchEvent(new CustomEvent('cretli-open-todo', { detail: { todoId } })), id);
        const title = page.locator('.todo-editor-dialog[open] .todo-item-title textarea');
        await expect(title).toHaveValue('Create an avatar with custom colours and accessories');
        const progress = page.locator('.todo-editor-dialog .todo-progress');
        await expect(progress).toBeVisible();
        await expect(progress.locator('.todo-step-title')).toHaveText(['First step', 'Add colour selection and persist user preferences', 'Build an editor with live preview, colour selection and automatic saving']);
        await expect(progress.locator('.todo-progress-bar > [data-state="done"]')).toHaveCount(1);
        await expect(progress.locator('.todo-progress-bar > span')).toHaveCount(3);
        expect(await progress.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
        await expect(page.locator('.todo-progress-extra')).toBeHidden();
        await page.screenshot({ path: testInfo.outputPath('progress.png') });
        await page.locator('.todo-progress-details > summary').click();
        await expect(page.locator('.todo-progress-extra .todo-stage')).toBeVisible();

        // A step opens in place and the heading leads back to the parent.
        await progress.getByRole('button', { name: /Add colour selection/ }).click();
        await expect(title).toHaveValue('Add colour selection and persist user preferences');
        await page.screenshot({ path: testInfo.outputPath('leaf.png') });
        await page.locator('.todo-editor-back').click();
        await expect(title).toHaveValue('Create an avatar with custom colours and accessories');
        await expect(progress).toBeVisible();

        // A large plan folds finished and distant work and unfolds the running stage.
        const add = async (data) => {
          const response = await page.request.post(`/api/todos${query}`, { headers, data });
          expect(response.ok()).toBeTruthy();
          return (await response.json()).item.id;
        };
        const plan = await add({ title: 'Home app with a flow editor', status: 'idea' });
        for (let n = 1; n <= 5; n += 1) await add({ title: `Finished part ${n}`, status: 'done', parentId: plan });
        const stage = await add({ title: 'Stage two: devices', status: 'idea', parentId: plan });
        await add({ title: 'Read the device list', status: 'done', parentId: stage });
        await add({ title: 'Show the live state of a device', status: 'doing', parentId: stage });
        await add({ title: 'Control lights and blinds', status: 'ready', parentId: stage });
        for (let n = 1; n <= 6; n += 1) await add({ title: `Later part ${n}`, status: 'ready', parentId: plan });
        await page.reload();
        await expect(page.locator('#chat-panel')).toHaveClass(/active/);
        await page.evaluate((todoId) => document.dispatchEvent(new CustomEvent('cretli-open-todo', { detail: { todoId } })), plan);
        await expect(progress.locator('[data-fold="done"] summary')).toContainText('4');
        await expect(progress.locator('[data-fold="next"] summary')).toContainText('3');
        await expect(progress.getByText('Show the live state of a device')).toBeVisible();
        await expect(progress.getByText('Finished part 1')).toBeHidden();
        await page.screenshot({ path: testInfo.outputPath('large.png') });
      } finally {
        await fs.rm(root, { recursive: true, force: true });
      }
    });
  });
}

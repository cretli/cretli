/**
 * Unified Projects panel (project model v2): one editor with the tabs Folders
 * (repo/context toggle), Appearance, Environments and hosts, Triggers and
 * Related; Settings -> Workspace points to it. The project registry is mocked,
 * so the spec never touches the e2e server's projects or workspaces.
 */
import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { pl } from '../../app_front/i18n/pl.js';

const WS = 'cretli:ws:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function projectRows() {
  return [
    {
      id: 'p-shop', name: 'Shop', slug: 'shop', notes: '', workspaceId: WS, workspaceFolders: [],
      triggers: { urls: [], screens: [], packages: [] }, environments: [],
      workspace: {
        id: WS, kind: 'folders', label: 'Shop', color: '', icon: '', defaultFolder: '/srv/shop',
        folders: [
          { path: '/srv/shop', name: 'shop', enabled: true, role: 'repo' },
          { path: '/srv/lib', name: 'lib', enabled: true, role: 'context' },
        ],
      },
    },
    {
      id: 'p-blog', name: 'Blog', slug: 'blog', notes: '', workspaceId: 'cretli:ws:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', workspaceFolders: [],
      triggers: { urls: [], screens: [], packages: [] }, environments: [], workspace: null,
    },
  ];
}

test('projects panel: tabs, human role toggle and the Settings -> Workspace pointer', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'pl'));
  const rolePosts = [];
  await page.route('**/api/projects', (route) => route.fulfill({ json: { projects: projectRows(), workspaceModel: 'v2' } }));
  await page.route('**/api/projects/ssh/config/refresh', (route) => route.fulfill({ json: { hosts: [], include: { present: true } } }));
  await page.route('**/api/projects/workspace-folders/role', async (route) => {
    rolePosts.push(route.request().postDataJSON());
    await route.fulfill({ status: 409, json: { ok: false, error: 'workspaceModelInvariant', code: 'workspaceModelInvariant', details: {} } });
  });
  await ensureAuthenticatedPage(page);
  const auth = await (await page.request.get('/api/auth-status')).json();
  const setup = await page.request.patch('/api/settings', {
    headers: { 'X-Cretli-Csrf': auth.csrfToken }, data: { firstRunSetupDismissed: true, workspaceAddPath: process.cwd(), workspaceAddAs: 'folder' },
  });
  expect(setup.ok()).toBe(true);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#chat-panel')).toBeVisible();
  // The Projects panel opens directly via its SPA route.
  await page.goto('/projects', { waitUntil: 'domcontentloaded' });

  const panel = page.locator('cr-projects-panel');
  const card = panel.locator('article', { hasText: 'Shop' });
  await expect(card).toBeVisible();
  await expect(card.getByText(pl.projects.unified.roleRepo, { exact: true })).toBeVisible();
  await card.getByRole('button', { name: pl.projects.edit, exact: true }).click();

  const dialog = panel.locator('cr-dialog');
  for (const key of ['tabFolders', 'tabAppearance', 'tabEnvironments', 'tabTriggers', 'tabRelated']) {
    await expect(dialog.getByRole('tab', { name: pl.projects.unified[key], exact: true })).toBeVisible();
  }
  // The free-text workspaceFolders editor is gone.
  await expect(dialog.getByText(pl.projects.workspaceFolders, { exact: true })).toHaveCount(0);

  // Promote the context folder: the panel calls the human-only role route and shows the refusal.
  const libRow = dialog.locator('.folder-row[data-folder="/srv/lib"]');
  await libRow.getByRole('button', { name: pl.projects.unified.roleRepo, exact: true }).click();
  await expect.poll(() => rolePosts.length).toBe(1);
  expect(rolePosts[0]).toEqual({ workspaceId: WS, folder: '/srv/lib', role: 'repo' });
  await expect(dialog.getByRole('alert')).toContainText(pl.projects.unified.errors.workspaceModelInvariant);

  await dialog.getByRole('tab', { name: pl.projects.unified.tabRelated, exact: true }).click();
  await expect(dialog.getByRole('checkbox', { name: 'Blog' })).toBeVisible();
  await dialog.getByRole('tab', { name: pl.projects.unified.tabAppearance, exact: true }).click();
  await dialog.getByText(pl.projects.unified.sidebarLabel, { exact: true }).click();
  await expect(dialog.locator('.appearance-label input')).toBeFocused();
  await expect(dialog.locator('.appearance-label input')).toHaveAccessibleName(pl.projects.unified.sidebarLabel);

  await page.goto('/settings/workspace', { waitUntil: 'domcontentloaded' });
  const section = page.locator('.settings-section[data-settings-tab="workspace"]');
  await expect(section.getByText(pl.projects.unified.settingsMoved)).toBeVisible();
  await expect(section.locator('.settings-workspace-box')).toBeHidden();
  await section.getByRole('button', { name: pl.projects.unified.openProjects }).click();
  await expect(panel).toBeVisible();
});

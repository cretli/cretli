/** Companion settings use the isolated E2E server; project writes are mocked. */
import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage, cretliCsrfHeaders } from './chat-e2e-helpers.js';
import { pl } from '../../app_front/i18n/pl.js';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'pl'));
  await ensureAuthenticatedPage(page);
  const settings = await (await page.request.get('/api/settings')).json();
  // Use a fixed response so navigation cannot cancel an in-flight route.fetch.
  // Both panels can open without persisting onboarding or workspace changes.
  await page.route('**/api/settings', (route) => route.fulfill({ json: {
    ...settings, firstRunSetupDismissed: true,
    workspaces: [{ id: 'companion-e2e', label: 'Companion E2E', workspaceFolder: process.cwd(), kind: 'folders', folders: [] }],
  } }));
});

test('project triggers warn about an empty pattern and show an indexed URL error', async ({ page }) => {
  const project = {
    id: 'p-companion-e2e', name: 'Companion E2E', slug: 'companion-e2e', notes: '',
    workspaceId: 'cretli:ws:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', workspaceFolders: [],
    triggers: { urls: [], screens: [], packages: [] }, environments: [], workspace: null,
  };
  await page.route('**/api/projects', (route) => route.fulfill({ json: { projects: [project], workspaceModel: 'v2' } }));
  await page.route('**/api/projects/ssh/config/refresh', (route) => route.fulfill({ json: { hosts: [], include: { present: true } } }));
  await page.route(`**/api/projects/${project.id}`, async (route) => {
    expect(route.request().method()).toBe('PATCH');
    expect(route.request().postDataJSON().triggers.urls).toEqual(['exa mple.com']);
    await route.fulfill({ status: 400, json: { error: 'projectInvalid', field: 'triggers.urls[0]' } });
  });
  await page.goto('/projects', { waitUntil: 'domcontentloaded' });
  const panel = page.locator('cr-projects-panel');
  await panel.locator('article', { hasText: project.name }).getByRole('button', { name: pl.projects.edit, exact: true }).click();
  const dialog = panel.locator('cr-dialog');
  await dialog.getByRole('tab', { name: pl.projects.unified.tabTriggers, exact: true }).click();
  const screens = dialog.getByRole('textbox', { name: '/cart* => src/cart/', exact: true });
  await screens.fill(' => note');
  await expect(dialog.getByText(pl.projects.triggerScreensEmptyPattern)).toBeVisible();
  await screens.fill('/shop => note');
  await expect(dialog.getByText(pl.projects.triggerScreensEmptyPattern)).toBeHidden();
  await dialog.getByRole('textbox', { name: 'example.com *.example.com/admin*', exact: true }).fill('exa mple.com');
  await dialog.getByRole('button', { name: pl.projects.save, exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('triggers.urls[0]');
});

test('companion settings generate a code, list a paired phone and revoke access', async ({ page }) => {
  let deviceId;
  const headers = await cretliCsrfHeaders(page.request);
  try {
    await page.goto('/settings/connection-companion', { waitUntil: 'domcontentloaded' });
    const role = (name) => page.locator(`[data-role="companion-${name}"]:visible`);
    await role('pair').click();
    const code = await role('pairing').locator('code').innerText();
    expect(code.trim()).not.toBe('');
    const result = await page.request.post('/api/companion/pair', { data: { name: 'Companion E2E phone', code } });
    expect(result.ok()).toBe(true);
    const paired = await result.json();
    deviceId = paired.device.id;
    await role('refresh').click();
    const row = role('devices').locator('li').filter({ hasText: 'Companion E2E phone' });
    await expect(row).toBeVisible();
    await row.locator('[data-role="companion-revoke"]').click();
    await expect(role('devices')).not.toContainText('Companion E2E phone');
    const me = await page.request.get('/api/companion/me', { headers: { Authorization: `Bearer ${paired.token}` } });
    expect(me.status()).toBe(401);
  } finally {
    // Revoke only this test's phone even when a UI assertion fails.
    if (deviceId) {
      const cleanup = await page.request.delete(`/api/companion/devices/${deviceId}`, { headers });
      expect([200, 404]).toContain(cleanup.status());
    }
  }
});

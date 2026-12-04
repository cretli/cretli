import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';
import { ensureScopedRouteContext, buildScopedPanelPath } from './spa-route-helpers.js';

const snapshot = {
  id: '2026-01-02T03-04-05-000Z', createdAt: '2026-01-02T03:04:05Z',
  fileCount: 1, totalBytes: 1024, sqliteCount: 0, prunedSqliteCount: 1, warningCount: 1,
};

for (const width of [1440, 390]) {
  test(`automatic backup controls and recovery at ${width}px`, async ({ page }) => {
    test.setTimeout(60000);
    await page.setViewportSize({ width, height: 900 });
    await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
    let runs = 0;
    await page.route('**/api/local-backups**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/run')) {
        runs += 1;
        return route.fulfill({ status: 202, json: { ok: true } });
      }
      if (url.pathname.endsWith(snapshot.id)) return route.fulfill({ json: {
        ok: true, snapshot, nextOffset: null, totalFiles: 2,
        files: [
          { path: 'chats.json', size: 1024, available: true, records: 12, sha256: 'a'.repeat(64) },
          { path: 'recovery.sqlite', size: 4096, available: false, records: null, sha256: 'b'.repeat(64) },
        ],
      } });
      return route.fulfill({ json: {
        ok: true, snapshots: [snapshot], invalidCount: 1, unfinishedCount: 1,
        service: { available: true, running: runs > 0, hasError: false },
      } });
    });
    await ensureAuthenticatedPage(page);
    const scope = await ensureScopedRouteContext(page.request);
    await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', 'backups'));
    await expect(page.locator('cr-local-backup-panel').first()).toBeAttached();
    await page.evaluate(async () => {
      await customElements.whenDefined('cr-local-backup-panel');
      const fixture = document.createElement('div'); fixture.id = 'backup-fixture';
      const style = document.createElement('style');
      style.textContent = 'body > :not(#backup-fixture) { display:none!important }';
      document.head.append(style);
      fixture.append(document.createElement('cr-local-backup-panel')); document.body.append(fixture);
    });
    const panel = page.locator('#backup-fixture cr-local-backup-panel');
    await expect(panel).toContainText('SQLite files removed by retention: 1');
    await expect(panel).toContainText('Partial copy');
    await expect(panel).toContainText('Unreadable snapshots: 1');
    await expect(panel).toContainText('Unfinished snapshot directories: 1');
    await panel.getByRole('button', { name: 'Files and recovery', exact: true }).click();
    const dialog = panel.locator('cr-dialog');
    await expect(dialog).toContainText('stop Cretli');
    await expect(dialog).toContainText('Records: 12');
    const download = dialog.getByRole('link', { name: 'Download selected file' });
    await expect(download).toHaveAttribute('href', /file\?path=chats.json$/);
    await expect(dialog.locator('pre').first()).toContainText("--only 'chats.json'");
    await expect(dialog.locator('pre').first()).not.toContainText('--apply');
    await expect(dialog.locator('pre').last()).toContainText('--apply');
    expect(await dialog.locator('.dialog').evaluate((el) => el.getBoundingClientRect().width <= window.innerWidth)).toBe(true);
    await dialog.getByRole('button', { name: 'Close', exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    await panel.getByRole('button', { name: 'Create backup now', exact: true }).click();
    await expect(panel.getByRole('button', { name: 'Backup in progress…', exact: true })).toBeDisabled();
    expect(runs).toBe(1);
  });
}

import { test, expect } from '@playwright/test';
import {
  createChatViaApi,
  cretliCsrfHeaders,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
} from './chat-e2e-helpers.js';

/** The "Decisions" tab of the chat side panel against a real server: content, archive and empty state. */

test.use({ serviceWorkers: 'block' });

// One test for both widths: a second run would register another workspace on the same folder, and
// the server then refuses every decision write (`todo_home_shared`).
test('chat side panel lists and archives the decisions of the open chat on mobile and desktop', async ({ page }) => {
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
  await ensureMockNewChatEnvironment(page);
  const headers = await cretliCsrfHeaders(page.request);
  const chat = await createChatViaApi(page.request, {
    title: 'Decisions panel fixture', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
  });
  const tab = page.locator('#chat-settings-tab-decisions');
  const openTab = async () => {
    await page.evaluate(() => document.getElementById('chat-settings-btn')?.click());
    await page.locator('#chat-settings-tab-btn-decisions').click();
  };
  try {
    for (const width of [390, 1440]) {
      const summary = `Long context that has to stay readable on a phone. ${'More detail about the restart. '.repeat(6)}`.trim();
      const created = await page.request.post('/api/decisions/request', {
        headers,
        data: {
          chatId: chat.id,
          idempotencyKey: `decisions-panel-${width}-${Date.now()}`,
          title: `Restart the server at ${width}?`,
          summary,
          options: [{ id: 'yes', label: 'Yes', effect: 'Restarts' }, { id: 'no', label: 'No', effect: 'Keeps running' }],
          recommended: 'no',
          why: 'Nothing changed.',
        },
      });
      expect(created.ok(), await created.text()).toBeTruthy();

      await page.setViewportSize({ width, height: 844 });
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(page.locator('#chat-panel')).toBeVisible();
      await ensureSidebarOpen(page);
      await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chat.id}"]`).first().click();
      await expect(page.locator(`.chat-tab-pane.active[data-chat-id="${chat.id}"]`)).toBeVisible();
      await openTab();

      await expect(tab.locator('.chat-decisions-count')).toHaveText('Pending decisions: 1');
      await expect(tab.locator('.chat-decisions-title')).toHaveText(`Restart the server at ${width}?`);
      await expect(tab.locator('.chat-decisions-content')).toContainText(summary);
      // Wrapped, not clipped, and inside the panel.
      const content = await tab.locator('.chat-decisions-content').boundingBox();
      const item = await tab.locator('.chat-decisions-item').boundingBox();
      expect(content.height).toBeGreaterThan(30);
      expect(content.x + content.width).toBeLessThanOrEqual(item.x + item.width + 0.5);
      expect(item.x + item.width).toBeLessThanOrEqual(width);
      // Nothing to save here: the footer only closes.
      await expect(page.locator('#chat-settings-save')).toBeHidden();
      await expect(page.locator('#chat-settings-cancel')).toHaveText('Close');
      await page.screenshot({ path: `test-results/chat-decisions-panel-${width}.png` });
      await page.locator('#chat-settings-tab-btn-chat').click();
      await expect(page.locator('#chat-settings-save')).toBeVisible();
      await expect(page.locator('#chat-settings-cancel')).toHaveText('Cancel');
      await page.locator('#chat-settings-tab-btn-decisions').click();

      await tab.locator('[data-decision-action="answer"]').click();
      await expect(page.locator('.chat-decision-dialog cr-decision-widget')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.locator('.chat-decision-dialog')).toHaveCount(0);

      if (!(await tab.isVisible())) await openTab();
      await tab.locator('[data-decision-action="archive"]').click();
      await expect(tab.locator('.chat-decisions-item')).toHaveCount(0);
      await expect(tab.locator('.chat-decisions-count')).toHaveText('No pending decisions in this chat.');
    }
  } finally {
    await deleteChatViaApi(page.request, chat.id);
  }
});

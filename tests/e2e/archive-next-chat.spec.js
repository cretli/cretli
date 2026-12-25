import { test, expect } from '@playwright/test';
import {
  ensureMockNewChatEnvironment, ensureSidebarOpen,
  createChatViaApi, cretliCsrfHeaders, deleteChatViaApi,
} from './chat-e2e-helpers.js';

for (const [label, viewport] of /** @type {const} */ ([
  ['desktop', { width: 1440, height: 900 }],
  ['phone', { width: 390, height: 844 }],
])) {
  test.describe(label, () => {
    test.use({ serviceWorkers: 'block', viewport });

    test('archiving the open chat opens its neighbor in the sidebar tree', async ({ page }) => {
      await page.addInitScript(() => {
        localStorage.setItem('cretli-chat-archive-skip-confirm', '1');
        localStorage.setItem('cretli-sidebar-open', '1');
        // The flat view lists every chat once, however many groups share the folder.
        localStorage.setItem('cretli-sidebar-view-mode', 'all');
        // A fixed order: the default one of this view moves every opened chat to the top.
        localStorage.setItem('cretli-sidebar-sort-merged', '1');
        localStorage.setItem('cretli-sidebar-sort-mode', 'title');
      });
      await ensureMockNewChatEnvironment(page);
      const seeded = [];
      // Live rows only: the flat view keeps archived chats in a section of their day.
      const row = (id) => page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${id}"]:not([data-archived="1"])`);
      // Direct clicks: rows may still be moving in the reorder animation, and a phone drawer may be closed.
      const click = (locator) => locator.evaluate((el) => /** @type {HTMLElement} */ (el).click());
      const expectOpen = (id) => expect(page.getByRole('button', {
        name: `· ${seeded.find((chat) => chat.id === id).title}`,
      })).toBeVisible();
      const open = async (id) => {
        await click(row(id));
        await expectOpen(id);
      };
      try {
        for (let index = 0; index < 7; index += 1) {
          seeded.push(await createChatViaApi(page.request, {
            title: `Archive next ${index}`, transport: 'opencode', model: 'opencode/mock-model',
            workspaceFolder: process.cwd(),
          }));
        }
        await page.reload({ waitUntil: 'domcontentloaded' });
        await ensureSidebarOpen(page);
        for (const chat of seeded) await expect(row(chat.id)).toBeVisible();
        const own = new Set(seeded.map((chat) => chat.id));
        const order = (await page.locator('#app-sidebar .sidebar-chat-item[data-chat-id]')
          .evaluateAll((rows) => rows.map((el) => el.getAttribute('data-chat-id')))).filter((id) => own.has(id));
        expect(order).toHaveLength(7);

        // Sidebar button: the row below.
        await open(order[0]);
        await click(row(order[0]).locator('.sidebar-chat-archive-btn'));
        await expectOpen(order[1]);
        await expect(row(order[0])).toHaveCount(0);

        // "Check and archive": the server archives, the client only learns the result.
        await page.route('**/api/chat-archivist/assess', (route) => route.fulfill({
          json: { ok: true, assessment: { id: 'e2e', verdict: 'completed', reason: 'Done' } },
        }));
        await page.route('**/api/chat-archivist/archive', async (route) => {
          const response = await page.request.patch(`/api/chats/${order[1]}`, {
            headers: await cretliCsrfHeaders(page.request), data: { archived: true },
          });
          const body = await response.json();
          expect(body.ok).toBe(true);
          await route.fulfill({ json: { ok: true, action: { archivedAt: body.chat.archivedAt } } });
        });
        await click(page.locator('#chat-check-archive-menu-btn'));
        await page.locator('.chat-completion-dialog cr-bar-button[variant="primary"]').click();
        await expectOpen(order[2]);
        await expect(row(order[1])).toHaveCount(0);

        // Last row: the one above.
        await open(order[6]);
        await click(row(order[6]).locator('.sidebar-chat-archive-btn'));
        await expectOpen(order[5]);
        await expect(row(order[6])).toHaveCount(0);

        // The agents view renders no chat rows: the remembered tree order decides.
        await open(order[2]);
        await ensureSidebarOpen(page);
        await page.locator('#app-sidebar').getByRole('button', { name: 'Agents', exact: true }).click();
        await expect(row(order[2])).toHaveCount(0);
        await click(page.locator('#chat-archive-menu-btn'));
        await expectOpen(order[3]);
      } finally {
        for (const chat of seeded) await deleteChatViaApi(page.request, chat.id);
      }
    });
  });
}

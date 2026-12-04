import { test, expect } from '@playwright/test';
import {
  ensureMockNewChatEnvironment, ensureSidebarOpen,
  createChatViaApi, deleteChatViaApi,
} from './chat-e2e-helpers.js';

test.use({
  serviceWorkers: 'block', hasTouch: true, isMobile: true,
  viewport: { width: 390, height: 844 },
});

async function swipeRight(page, row) {
  await row.click({ trial: true });
  const box = await row.boundingBox();
  expect(box).toBeTruthy();
  const x = box.x + box.width * 0.4;
  const y = box.y + box.height / 2;
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] });
    for (let step = 1; step <= 5; step++) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: x + step * 22, y, id: 1 }],
      });
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } finally {
    await touch.detach();
  }
}

test('successive archive swipes hide rows while writes wait, refresh once and roll back a refusal', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cretli-chat-archive-skip-confirm', '1');
    localStorage.setItem('cretli-sidebar-view-mode', 'all');
    localStorage.setItem('cretli-sidebar-open', '1');
  });
  await ensureMockNewChatEnvironment(page);
  const seeded = [];
  const releases = new Map();
  try {
    for (let index = 0; index < 4; index++) {
      seeded.push(await createChatViaApi(page.request, {
        title: `Archive burst ${index}`, transport: 'opencode', model: 'opencode/mock-model',
        workspaceFolder: process.cwd(),
      }));
    }
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ensureSidebarOpen(page);
    const row = (id) => page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${id}"]`);
    const [first, second, refused, keeper] = seeded;
    await expect(row(first.id)).toBeVisible();
    await row(keeper.id).click();
    await ensureSidebarOpen(page);
    await expect(row(keeper.id)).toHaveClass(/is-active/);
    await page.waitForTimeout(800);

    let listGets = 0;
    page.on('request', (request) => {
      if (request.method() === 'GET' && new URL(request.url()).pathname === '/api/chats') listGets += 1;
    });
    for (const chat of [first, second, refused]) {
      await page.route(`**/api/chats/${chat.id}*`, async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue();
        await new Promise((resolve) => releases.set(chat.id, resolve));
        if (chat.id === refused.id) {
          await route.fulfill({ status: 409, json: { ok: false, code: 'CHAT_ARCHIVE_BUSY' } });
        } else {
          const response = await route.fetch();
          await route.fulfill({ response });
        }
      });
    }

    await swipeRight(page, row(first.id));
    await expect(row(first.id)).toHaveCount(0, { timeout: 3000 });
    await swipeRight(page, row(second.id));
    await expect(row(second.id)).toHaveCount(0);
    await expect.poll(() => releases.size).toBe(2);
    expect(listGets).toBe(0);
    releases.get(second.id)();
    await page.waitForTimeout(650);
    expect(listGets).toBe(0, 'no full list read while another archive write is pending');
    await expect(row(first.id)).toHaveCount(0);
    releases.get(first.id)();
    await expect.poll(() => listGets).toBe(1);
    await expect(row(keeper.id)).toHaveClass(/is-active/);
    await expect(row(first.id)).toHaveCount(0);
    await expect(row(second.id)).toHaveCount(0);

    page.on('dialog', (dialog) => dialog.dismiss());
    await swipeRight(page, row(refused.id));
    await expect(row(refused.id)).toHaveCount(0);
    await expect.poll(() => releases.has(refused.id)).toBe(true);
    releases.get(refused.id)();
    await expect(row(refused.id)).toBeVisible();
    await expect(row(keeper.id)).toHaveClass(/is-active/);
  } finally {
    for (const release of releases.values()) release();
    for (const chat of seeded) await deleteChatViaApi(page.request, chat.id);
  }
});

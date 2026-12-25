import { test, expect } from '@playwright/test';
import { ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');

test('new chat: the typed message and attachment survive closing, a reload and a failed upload', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const modal = page.locator('#chat-new-modal');
  const input = modal.locator('#chat-new-message-input');
  const chip = modal.locator('.chat-new-attachment');
  const open = async () => {
    await ensureSidebarOpen(page);
    await page.locator('.sidebar-workspace-new-btn').first().click();
    await expect(modal).toBeVisible();
  };
  const close = async () => {
    await modal.locator('#chat-new-close').click();
    await expect(modal).toBeHidden();
  };

  await page.route('**/api/upload*/**', (route) => route.abort());
  await page.route('**/api/upload*', (route) => route.abort());
  await open();
  await input.fill('unsent draft');
  await modal.locator('#chat-new-attach-input').setInputFiles({ name: 'shot.png', mimeType: 'image/png', buffer: PNG });
  await page.getByRole('button', { name: 'OK' }).click();
  await expect(modal.locator('.chat-new-attachment-retry')).toBeVisible();
  await close();
  await open();
  await expect(input).toHaveValue('unsent draft');
  await expect(chip).toHaveCount(1);

  await page.reload();
  await open();
  await expect(input).toHaveValue('unsent draft');
  await expect(modal.locator('.chat-new-attachment img')).toBeVisible();
  await expect(modal.locator('.chat-new-attachment-retry')).toBeVisible();

  await page.unroute('**/api/upload*/**');
  await page.unroute('**/api/upload*');
  await close();
  await open();
  await expect(chip).toContainText('shot.png');
  await expect(modal.locator('.chat-new-attachment-retry')).toHaveCount(0);

  await page.reload();
  await open();
  await expect(chip).toContainText('shot.png');
  await modal.locator('.chat-new-attachment-remove').click();
  await input.fill('');
  await close();
  await open();
  await expect(input).toHaveValue('');
  await expect(chip).toHaveCount(0);
});

for (const outcome of ['accepted', 'edited', 'rejected', 'unconfirmed']) {
  test(`new chat: first message survives a disconnected pane (${outcome})`, async ({ page }) => {
    // The direct path: used by harnesses without operation support and after opting out of the outbox.
    await page.addInitScript(() => localStorage.setItem('cretli-chat-outbox-create', '0'));
    await page.route('**/api/claude/status*', route => route.fulfill({ json: { ok: true, ready: true, sdkAvailable: true } }));
    await page.route('**/api/claude/models*', route => route.fulfill({ json: { ok: true, models: [{ id: 'example', name: 'Example' }] } }));
    await ensureMockNewChatEnvironment(page);
    await page.evaluate(() => localStorage.setItem('cretli-new-chat-last-executor', JSON.stringify({ harness: 'claude', model: 'example' })));
    await ensureSidebarOpen(page);
    const modal = page.locator('#chat-new-modal');
    const input = modal.locator('#chat-new-message-input');
    await page.locator('.sidebar-workspace-new-btn').first().click();
    await expect(modal.locator('#chat-new-model-select')).toHaveValue('example');
    const message = 'first message\nsecond line';
    await input.fill(message);
    await expect(modal.locator('#chat-new-open-toggle')).toHaveAttribute('aria-checked', 'true');
    const id = '11111111-2222-4333-8444-555555555555';
    const sent = [];
    await page.routeWebSocket('**/*', socket => socket.onMessage(message => sent.push(String(message))));
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/api/chats', async route => {
      if (route.request().method() !== 'POST') return route.fallback();
      await gate;
      const initialRun = outcome === 'unconfirmed' ? undefined : { started: outcome === 'accepted' || outcome === 'edited', error: 'Test failure' };
      await route.fulfill({ json: { ok: true, chat: { id, title: 'Example', agentTransport: 'claude', model: 'example' }, initialRun } });
    });
    const create = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/chats'));
    await modal.locator('#chat-new-create').click();
    const payload = (await create).postDataJSON();
    if (outcome === 'edited') await input.fill('a later edit');
    release();
    expect(payload.initialMessage).toBe(message);
    await expect(modal).toBeHidden();
    if (outcome === 'accepted') {
      expect(await page.evaluate(() => localStorage.getItem('cretli.newChat.draft'))).toBeNull();
    } else if (outcome === 'edited') {
      await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('cretli.newChat.draft'))?.text)).toBe('a later edit');
    } else {
      await expect(page.locator('.send-keys-input:visible').first()).toHaveValue(message);
    }
    expect(sent.some(message => message.includes('first message'))).toBe(false);
  });
}

test('dialog heading and field typography stay aligned on desktop and mobile', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  await ensureSidebarOpen(page);
  await page.locator('.sidebar-workspace-new-btn').first().click();
  const modal = page.locator('#chat-new-modal');
  await expect(modal.locator('#chat-new-message-input')).toBeVisible();
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    const metrics = await modal.evaluate(async root => {
      await document.fonts.ready;
      const find = selector => root.querySelector(selector);
      const center = selector => {
        const rect = find(selector).getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      const labels = ['#chat-new-agent-model-label', '#chat-new-workspace-heading', 'label[for="chat-new-message-input"]'];
      const todo = document.querySelector('#todo-new-modal');
      const todoInput = todo.querySelector('#todo-new-title').shadowRoot.querySelector('input');
      const todoBody = todo.querySelector('#todo-new-body').shadowRoot.querySelector('textarea');
      return {
        rootSize: parseFloat(getComputedStyle(document.documentElement).fontSize),
        offset: Math.abs(center('#chat-new-heading') - center('#chat-new-close')),
        labels: [...labels.map(find), todo.querySelector('label[for="todo-new-title"]')].map(el => {
          const style = getComputedStyle(el);
          return [style.fontSize, style.fontWeight, style.color, style.lineHeight].join(' ');
        }),
        sizes: [todoInput, todoBody, find('#chat-new-message-input'), find('#chat-new-agent-model').shadowRoot.querySelector('.trigger'),
          find('#chat-new-account').shadowRoot.querySelector('.trigger')].map(el => getComputedStyle(el).fontSize),
      };
    });
    expect(metrics.offset).toBeLessThan(1);
    expect(new Set(metrics.labels).size, JSON.stringify(metrics)).toBe(1);
    expect(new Set(metrics.sizes).size, JSON.stringify(metrics)).toBe(1);
    expect(parseFloat(metrics.sizes[0])).toBeCloseTo(metrics.rootSize * 0.875);
  }
});

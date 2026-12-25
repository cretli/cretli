import { test, expect } from '@playwright/test';
import { createChatViaApi, cretliCsrfHeaders, deleteChatViaApi, ensureMockNewChatEnvironment } from './chat-e2e-helpers.js';

/**
 * Phone-width chat drawer: AI quick-reply suggestions load in their own row above the static
 * replies, so the static chips keep their exact on-screen position (top/left of the first and
 * last chip) through loading, ready, an empty answer and an HTTP error. The suggestions endpoint
 * is mocked and held back until the test releases it.
 */
test.use({ viewport: { width: 390, height: 844 } });

const STATIC_REPLIES = ['Yes', 'No', 'Continue', 'Check it'];

function createGate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

test('quick replies: static chips never move while AI suggestions load, arrive, are empty or fail', async ({ page }) => {
  /** @type {Array<{ gate: ReturnType<typeof createGate>, status: number, body: any }>} */
  const responses = [];
  let requestCount = 0;
  await page.route((url) => url.pathname.endsWith('/quick-replies'), async (route) => {
    const index = requestCount++;
    while (!responses[index]) await new Promise((resolve) => setTimeout(resolve, 20));
    const { gate, status, body } = responses[index];
    await gate.promise;
    await route.fulfill({ status, json: body });
  });
  const queue = (status, body) => {
    const gate = createGate();
    responses.push({ gate, status, body });
    return gate;
  };

  await ensureMockNewChatEnvironment(page);
  const settings = await page.request.patch('/api/settings', {
    headers: await cretliCsrfHeaders(page.request),
    data: { chatQuickReplies: { enabled: true, sendImmediately: false, replies: STATIC_REPLIES, aiSuggestions: { enabled: true } } },
  });
  expect(settings.ok()).toBeTruthy();
  const chat = await createChatViaApi(page.request, { title: 'Quick replies layout', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await ensureMockNewChatEnvironment(page);
    // A phone-width sidebar renders the chat in several lists; any copy opens the same chat.
    await page.evaluate((id) => {
      const item = document.querySelector(`#app-sidebar .sidebar-chat-item[data-chat-id="${id}"]`);
      if (item instanceof HTMLElement && !item.classList.contains('is-active')) item.click();
    }, chat.id);
    const pane = page.locator('.chat-tab-pane.active');
    const drawer = pane.locator('.chat-mobile-overscroll-actions');
    const aiRow = drawer.locator('.chat-mobile-ai-replies');
    const staticChips = drawer.locator('.chat-mobile-quick-replies [data-quick-reply]');
    const statusButton = pane.locator('cr-icon-button.chat-composer-status');

    const waitForSettled = async (open) => {
      await expect.poll(() => drawer.evaluate((el) => el.style.transform)).toBe(open ? 'translateY(0px)' : 'translateY(100%)');
      await page.evaluate(async () => { for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame); });
    };
    const measure = async () => {
      await page.evaluate(async () => { for (let i = 0; i < 3; i++) await new Promise(requestAnimationFrame); });
      return staticChips.evaluateAll((nodes) => {
        const pick = (node) => { const box = node.getBoundingClientRect(); return { top: box.top, left: box.left }; };
        return { first: pick(nodes[0]), last: pick(nodes[nodes.length - 1]), texts: nodes.map((node) => node.dataset.quickReply) };
      });
    };
    const expectSame = (actual, baseline, label) => {
      expect(actual.texts, `${label}: order`).toEqual(baseline.texts);
      for (const edge of ['first', 'last']) {
        for (const axis of ['top', 'left']) {
          expect(Math.abs(actual[edge][axis] - baseline[edge][axis]), `${label}: ${edge}.${axis} ${JSON.stringify(actual)} vs ${JSON.stringify(baseline)}`).toBeLessThanOrEqual(1);
        }
      }
    };
    const toggleDrawer = async (open) => {
      await statusButton.click();
      await waitForSettled(open);
    };

    // Run 1: loading -> ready.
    const early = queue(200, { ok: true, source: 'partial', progress: 1, suggestions: ['Run the tests'] });
    const first = queue(200, { ok: true, suggestions: ['Run the tests', 'Open a PR'] });
    await toggleDrawer(true);
    await expect(aiRow).toHaveAttribute('data-state', 'loading');
    await expect(aiRow).toHaveAttribute('aria-busy', 'true');
    await expect(aiRow.locator('.chat-mobile-ai-reply-skeleton')).toHaveCount(3);
    const loading = await measure();
    expect(loading.texts).toEqual(STATIC_REPLIES);
    early.release();
    await expect(aiRow.locator('[data-quick-reply]')).toHaveCount(1);
    await expect(aiRow).toHaveAttribute('aria-busy', 'true');
    const left = await aiRow.locator('[data-quick-reply]').first().evaluate(el => el.getBoundingClientRect().left);
    expect(Math.abs(left - loading.first.left)).toBeLessThanOrEqual(1);
    first.release();
    await expect(aiRow).toHaveAttribute('aria-busy', 'false');
    await expect(aiRow).toHaveAttribute('data-state', 'ready');
    await expect(aiRow.locator('[data-quick-reply]')).toHaveCount(2);
    expectSame(await measure(), loading, 'ready');
    await toggleDrawer(false);

    // Run 2: the cache is shown at once, then an empty answer leaves a quiet placeholder.
    const empty = queue(200, { ok: true, suggestions: [] });
    await toggleDrawer(true);
    await expect(aiRow).toHaveAttribute('data-state', 'ready');
    expectSame(await measure(), loading, 'cached');
    empty.release();
    await expect(aiRow).toHaveAttribute('data-state', 'empty');
    await expect(aiRow.locator('.chat-mobile-ai-replies-placeholder')).toBeVisible();
    expectSame(await measure(), loading, 'empty');
    await toggleDrawer(false);
    await expect(aiRow).toBeHidden();

    // Run 3: no cache any more -> loading, then an HTTP error.
    const failed = queue(500, { ok: false, error: 'mock failure' });
    await toggleDrawer(true);
    await expect(aiRow).toHaveAttribute('data-state', 'loading');
    expectSame(await measure(), loading, 'loading again');
    failed.release();
    await expect(aiRow).toHaveAttribute('data-state', 'error');
    // The error message carries its own Retry next to the permanent refresh icon.
    await expect(aiRow.locator('cr-bar-button[data-ai-quick-reply-refresh]')).toBeVisible();
    await expect(aiRow.locator('cr-icon-button[data-ai-quick-reply-refresh]')).toBeVisible();
    expectSame(await measure(), loading, 'error');
    await toggleDrawer(false);
  } finally {
    await deleteChatViaApi(page.request, chat.id);
  }
});

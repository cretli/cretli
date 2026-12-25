import { test, expect } from '@playwright/test';
import { cretliCsrfHeaders, createChatViaApi, deleteChatViaApi, ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

const TODO_ID = 'aaaaaaaa-0000-4000-8000-0000000000aa';

/** Cards that share the card header (`cardContentStyles`) and the `cr-*` controls. */
const CARDS = [
  ['watcher', 'settings', { section: 'watcher' }],
  ['network', 'settings', { section: 'connection-network', tab: 'policy' }],
  ['play-auto', 'settings', { section: 'android-play', tab: 'auto', packageName: 'com.example.app' }],
  ['play-import', 'settings', { section: 'android-play', tab: 'import' }],
  ['api-key', 'settings', { section: 'interface-voice-engines', tab: 'openai' }],
  ['unlock', 'harness_unlock', { harness: 'codex' }],
  ['usage', 'usage', {}],
  ['handoff', 'browser_handoff', { browserSessionId: 's1', browserTabId: 't1' }],
  ['chat', 'chat', { chat_id: 'chat-example' }],
  ['todo', 'todo', { todo_ids: [TODO_ID], mode: 'card' }],
  ['consent', 'consent', { kind: 'port_expose', consent_id: 'consent-look' }],
];

for (const width of [1280, 390]) {
  test(`chat cards use the shared header and controls at ${width}px`, async ({ page }, testInfo) => {
    await ensureMockNewChatEnvironment(page);
    const chat = await createChatViaApi(page.request, { title: 'widget-look', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
    const items = new Map(CARDS.map(([id, type, props]) => [`look-${id}`, {
      id: `look-${id}`, chatId: chat.id, type, state: 'live', props, createdBy: 'server', createdAt: new Date().toISOString(),
    }]));
    await page.route(/\/api\/chat-widgets\/look-/, (route) => {
      const id = new URL(route.request().url()).pathname.split('/')[3];
      return route.fulfill({ json: { item: items.get(id) } });
    });
    items.get('look-consent').consent = { port: 4173, ttlMs: 3600000, expiresAt: Date.now() + 600000 };
    const row = { id: TODO_ID, title: 'Example task', status: 'idea', track: 'standard', plan: { markdown: '1. Step.' }, updatedAt: new Date().toISOString() };
    await page.route('**/api/chat-widgets/todo-resolve?*', (route) => route.fulfill({ json: { ok: true, entries: [{ state: 'found', ref: TODO_ID, id: TODO_ID, items: [row], workspaceFolder: process.cwd() }] } }));
    await page.route(`**/api/todos/${TODO_ID}/workflow-state?*`, (route) => route.fulfill({ json: { ok: true, workflow: null } }));
    let mode = 'autopilot';
    /** @type {any[]} */
    const patches = [];
    await page.route(/\/api\/workspace-watcher(?:\?|$)/, (route) => {
      if (route.request().method() === 'PATCH') {
        const body = route.request().postDataJSON();
        patches.push(body);
        mode = body.mode;
      }
      return route.fulfill({ json: { ok: true, watcher: { mode, orchestratorChatId: '78cab9a2-example', decisions: [] }, snapshot: { readyTodoCount: 1 } } });
    });
    await page.route('**/api/usage/plan-limits', (route) => route.fulfill({ json: {
      ok: true,
      planLimits: [{ harness: 'codex', rateLimitType: 'five_hour', utilization: 42, resetsAt: new Date(Date.now() + 3600000).toISOString() }],
      lockouts: [{ harness: 'codex', model: '', resetAt: new Date(Date.now() + 3600000).toISOString() }],
    } }));
    try {
      const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: [...items.keys()].map((id) => `cretli-widget id=${id}`).join('\n') }] } };
      const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
        headers: await cretliCsrfHeaders(page.request),
        data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
      });
      expect(post.ok(), await post.text()).toBeTruthy();
      await page.evaluate(() => localStorage.setItem('cretli-lang', 'pl'));
      await page.reload({ waitUntil: 'domcontentloaded' });
      await ensureSidebarOpen(page);
      await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chat.id}"]`).first().click();
      await page.setViewportSize({ width, height: 900 });
      const closeSidebar = page.locator('#sidebar-close-btn');
      if (await closeSidebar.isVisible()) await closeSidebar.click();
      const card = (/** @type {string} */ id) => page.locator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="look-${id}"]`);
      for (const [id] of CARDS) {
        await card(id).scrollIntoViewIfNeeded();
        await expect(card(id).locator('article.card')).toHaveAttribute('data-state', 'live');
        await page.waitForTimeout(400);
        // Raw browser controls in the document (outside a cr-* shadow root) mean a card left the design system.
        expect(await card(id).evaluate((el) => {
          const roots = [el, el.shadowRoot];
          return roots.flatMap((root) => [...(root?.querySelectorAll('select, input[type="checkbox"], progress') || [])]).map((node) => node.outerHTML.slice(0, 200));
        }), id).toEqual([]);
        expect(await card(id).evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${id} overflow`).toBe(true);
        await card(id).screenshot({ path: testInfo.outputPath(`${id}.png`) });
      }
      // The card's own stylesheet keeps fields and buttons apart.
      await expect.poll(() => card('api-key').locator('.cr-form').evaluate((el) => Number.parseFloat(getComputedStyle(el).rowGap) || 0)).toBeGreaterThan(0);
      // "More" opens the shared menu; the explain button is the shared small button.
      const more = card('todo').locator('cr-bar-button[data-action="more"]');
      await more.scrollIntoViewIfNeeded();
      await more.click();
      const menu = page.locator('cr-dropdown-menu:not([hidden])');
      await expect(menu.getByRole('menuitem').first()).toBeFocused();
      await page.screenshot({ path: testInfo.outputPath('todo-menu.png') });
      await page.keyboard.press('Escape');
      await expect(menu).toHaveCount(0);
      await expect(more).toBeFocused();
      await expect(card('consent').locator('cr-bar-button[data-action="explain"]')).toBeVisible();
      const watcher = card('watcher');
      await watcher.scrollIntoViewIfNeeded();
      // The status dot sits on the middle of the first text line.
      const dot = await watcher.locator('.todo-watcher-status').evaluate((el) => {
        const [mark, text] = [...el.children].map((node) => node.getBoundingClientRect());
        return { offset: (mark.top + mark.height / 2) - (text.top + text.height / 2), margin: getComputedStyle(el.children[0]).marginTop, line: text.height };
      });
      expect(Math.abs(dot.offset), JSON.stringify(dot)).toBeLessThan(1.5);
      await watcher.locator('cr-bar-select .trigger').click();
      await page.locator('.cr-bar-select-modal:not([hidden]) [data-value="observe"]').click();
      await expect.poll(() => patches).toEqual([{ mode: 'observe' }]);
      await expect(watcher.locator('cr-bar-select')).toHaveJSProperty('value', 'observe');
      await watcher.locator('[data-watcher-why]').click();
      await expect(watcher.locator('[data-watcher-embed-why]')).toBeVisible();
      await watcher.screenshot({ path: testInfo.outputPath('watcher-why.png') });
    } finally {
      await deleteChatViaApi(page.request, chat.id);
    }
  });
}

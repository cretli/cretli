import { test, expect } from '@playwright/test';
import {
  cretliCsrfHeaders,
  createChatViaApi,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
} from './chat-e2e-helpers.js';

/**
 * Opens the chat from the sidebar. The same chat can be listed under several workspace groups
 * (the e2e data dir may register the checkout more than once), so the first visible row is used.
 * @param {import('@playwright/test').Page} page
 * @param {string} chatId
 */
async function selectChatInSidebar(page, chatId) {
  await ensureSidebarOpen(page);
  const row = page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chatId}"]`).first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator('.chat-tab-pane.active')).toBeVisible();
}

const CONSENT_ID = 'pe-1';

// Fake backend for one agent `port_expose` call (policy `ask`): the server-authored
// `meta/chatWidget` record is written through the real history endpoint, while the widget instance
// read and the consent answer are answered from this in-memory state, so the test needs no real
// agent, port or Windows host. It models what the server does: the instance is live with the
// prompt data, and the answer settles it with a `resolution`.
function createFakeConsentBackend(chatId, widgetId) {
  const s = {
    item: {
      id: widgetId, chatId, type: 'consent', state: 'live', createdBy: 'server', createdAt: new Date().toISOString(),
      props: { kind: 'port_expose', consent_id: CONSENT_ID },
      consent: { port: 5173, reason: 'Phone test', ttlMs: 3_600_000, expiresAt: Date.now() + 600_000 },
    },
    exposed: null,
    refusal: null,
  };
  return {
    s,
    async install(page) {
      const json = (route, body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
      await page.route(`**/api/chat-widgets/${widgetId}?*`, (route) => json(route, { item: s.item }));
      await page.route('**/api/chat-widgets?*', (route) => json(route, { items: [s.item] }));
      await page.route(`**/api/port-exposures/consent/${CONSENT_ID}`, (route) => {
        const body = route.request().postDataJSON();
        if (['once', 'session', 'allow'].includes(body.decision)) s.exposed = { port: 5173, owner: `chat:${chatId}`, state: 'active' };
        else s.refusal = 'expose-denied-user';
        const { consent, ...rest } = s.item;
        void consent;
        s.item = { ...rest, state: 'done', resolution: { decision: body.decision, summary: 'port 5173', decidedAt: new Date().toISOString() } };
        return json(route, { ok: true, port: 5173 });
      });
    },
  };
}

test.describe.configure({ mode: 'serial' });

for (const decision of ['once', 'session', 'allow', 'deny']) {
  test(`port expose consent widget in the chat history: ${decision}`, async ({ page }) => {
    await ensureMockNewChatEnvironment(page);
    // The page's own request context carries the login session the mock environment set up.
    const request = page.request;
    const chat = await createChatViaApi(request, { title: `Expose consent ${decision}`, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd() });
    const widgetId = `e2e-consent-${decision}`;
    const fake = createFakeConsentBackend(chat.id, widgetId);
    await fake.install(page);
    try {
      const post = await request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
        headers: await cretliCsrfHeaders(request),
        data: {
          cursorSessionId: chat.cursorSessionId || '',
          events: [{ rec: { kind: 'meta', variant: 'chatWidget', payload: JSON.stringify({ widgetId }), createdAt: new Date().toISOString() } }],
        },
      });
      expect(post.ok(), await post.text()).toBeTruthy();

      await page.reload({ waitUntil: 'domcontentloaded' });
      await selectChatInSidebar(page, chat.id);
      const widget = page.locator(`.chat-tab-pane.active cr-chat-widget[data-widget-id="${widgetId}"]`);
      const card = widget.locator('[data-consent-widget]');
      await expect(card).toBeVisible();
      await expect(card).toContainText('5173');
      await expect(card).toContainText('Phone test');
      // No docked card above the send bar any more.
      await expect(page.locator('.chat-tab-pane.active cr-expose-consent')).toHaveCount(0);

      // The card lives in the chat history: a page reload restores it.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await selectChatInSidebar(page, chat.id);
      await expect(card).toBeVisible();

      // The sidebar may stay open as an overlay over the chat; close it before clicking card actions.
      const closeSidebar = page.locator('#sidebar-close-btn');
      if (await closeSidebar.isVisible()) await closeSidebar.click();
      await card.locator(`button[data-option-id="${decision}"]`).click();
      // The card stays in the history with the server-recorded outcome.
      const result = widget.locator('[data-widget-result]');
      await expect(result).toBeVisible();
      await expect(result).toHaveAttribute('data-decision', decision);
      await expect(result).toContainText('port 5173');
      if (['once', 'session', 'allow'].includes(decision)) expect(fake.s.exposed).toMatchObject({ port: 5173, owner: `chat:${chat.id}` });
      else expect(fake.s.refusal).toBe('expose-denied-user');

      // ...and survives a reload.
      await page.reload({ waitUntil: 'domcontentloaded' });
      await selectChatInSidebar(page, chat.id);
      await expect(result).toBeVisible();
      await expect(result).toHaveAttribute('data-decision', decision);
    } finally {
      await deleteChatViaApi(request, chat.id);
    }
  });
}

import { test, expect } from '@playwright/test';
import {
  createChatViaApi,
  cretliCsrfHeaders,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
} from './chat-e2e-helpers.js';

/**
 * Saved chat messages against a real server with two browser clients: star, live sync, jump to an old
 * message, two draft references, "Check" without sending, and rollback after a failed save.
 */

test.use({ serviceWorkers: 'block' });

const EVENT_COUNT = 200;
const OLD_QUESTION = 7;

function fixtureEvent(i) {
  const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(3);
  return i % 2 === 1
    ? { rec: { kind: 'localUser', text: `Saved fixture question ${i}: ${filler}` } }
    : { rec: { kind: 'sdk', event: { type: 'assistant', message: { content: [{ type: 'text', text: `Saved fixture answer ${i}. ${filler}` }] } } } };
}

/** The chat can be listed in several sidebar groups (recent, project): any of its rows selects it. */
async function selectChat(page, chatId) {
  await ensureSidebarOpen(page);
  await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${chatId}"]`).first().click();
  await expect(page.locator(`.chat-tab-pane.active[data-chat-id="${chatId}"]`)).toBeVisible();
}

/** Each answer closes its run, like a real turn, so answers stay separate cards. */
function fixtureEvents() {
  return Array.from({ length: EVENT_COUNT }, (_, i) => fixtureEvent(i + 1)).flatMap((event, i) => (
    i % 2 === 1 ? [event, { rec: { kind: 'sdk', event: { type: 'status', status: 'FINISHED' } } }] : [event]
  ));
}

async function openSavedTab(page) {
  // The settings entry sits in the toolbar actions menu; activate it directly.
  await page.evaluate(() => document.getElementById('chat-settings-btn')?.click());
  await page.locator('#chat-settings-tab-btn-saved').click();
  await expect(page.locator('#chat-settings-tab-saved .chat-saved-list')).toBeAttached();
}

test('saved messages: star, sync, old entry, two references, Check and rollback', async ({ page, browser }) => {
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
  await ensureMockNewChatEnvironment(page);
  const headers = await cretliCsrfHeaders(page.request);
  const chat = await createChatViaApi(page.request, {
    title: 'Saved messages fixture', transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
  });
  const secondContext = await browser.newContext({ storageState: await page.context().storageState(), serviceWorkers: 'block' });
  try {
    const posted = await page.request.post(`/api/chats/${chat.id}/history`, {
      headers, data: { cursorSessionId: '', events: fixtureEvents() },
    });
    expect(posted.ok()).toBeTruthy();
    const headSeq = async () => (await (await page.request.get(`/api/chats/${chat.id}/history?since=0&limit=1000`)).json()).headSeq;
    const history = await (await page.request.get(`/api/chats/${chat.id}/history?since=0&limit=1000`)).json();
    const oldSeq = history.events.find((row) => String(row.rec.text || '').startsWith(`Saved fixture question ${OLD_QUESTION}:`)).seq;
    const before = await headSeq();

    const second = await secondContext.newPage();
    await second.addInitScript(() => localStorage.setItem('cretli-lang', 'en'));
    for (const client of [page, second]) {
      await client.goto('/', { waitUntil: 'domcontentloaded' });
      await expect(client.locator('#chat-panel')).toBeVisible();
      await selectChat(client, chat.id);
    }

    // Star the newest answer on client one; client two shows it without a reload.
    const lastStar = (client) => client.locator('.chat-tab-pane.active .sdk-rich-stream cr-sdk-block[variant="assistant"], .chat-tab-pane.active .sdk-rich-stream cr-sdk-block').filter({ hasText: 'Saved fixture answer' }).last()
      .locator('button.action-btn--bookmark');
    await expect(lastStar(page)).toHaveAttribute('aria-pressed', 'false');
    await lastStar(page).click();
    await expect(lastStar(page)).toHaveAttribute('aria-pressed', 'true');
    await expect(lastStar(second)).toHaveAttribute('aria-pressed', 'true');

    // An old message saved from the other client, then opened from the panel.
    const old = await page.request.post('/api/message-bookmarks', { headers, data: { chatId: chat.id, seq: oldSeq } });
    expect(old.status()).toBe(201);
    await openSavedTab(page);
    const cards = page.locator('#chat-settings-tab-saved .chat-saved-card');
    await expect(cards).toHaveCount(2);
    await expect(page.locator('#chat-settings-save')).toBeHidden();
    await page.screenshot({ path: 'test-results/chat-saved-panel.png' });
    const oldCard = cards.filter({ hasText: `Saved fixture question ${OLD_QUESTION}:` });

    // Two references in the draft, no duplicates, nothing sent.
    await oldCard.locator('[data-saved-action="recall"]').click();
    const chips = page.locator('.chat-tab-pane.active .send-keys-ref-chip');
    await expect(chips).toHaveCount(1);
    await openSavedTab(page);
    await cards.filter({ hasText: 'Saved fixture answer' }).locator('[data-saved-action="recall"]').click();
    await expect(chips).toHaveCount(2);

    await openSavedTab(page);
    await oldCard.locator('[data-saved-action="check"]').click();
    await expect(chips).toHaveCount(2);
    const input = page.locator('.chat-tab-pane.active .send-keys-input');
    await expect(input).toHaveValue(/Check the current state/);
    expect(await headSeq()).toBe(before);

    // References and question survive a reload; a chip can be removed.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await selectChat(page, chat.id);
    await expect(chips).toHaveCount(2);
    await expect(input).toHaveValue(/Check the current state/);
    // The unpinned sidebar opened by the chat selection may still overlap the composer.
    await chips.first().locator('button').dispatchEvent('click');
    await expect(chips).toHaveCount(1);

    // Jump to the old message.
    await openSavedTab(page);
    await oldCard.locator('[data-saved-action="open"]').click();
    const target = page.locator(`.chat-tab-pane.active .sdk-rich-stream [data-history-seq="${oldSeq}"]`).first();
    await expect(target).toBeInViewport({ timeout: 30_000 });
    await expect(target.locator('button.action-btn--bookmark')).toHaveAttribute('aria-pressed', 'true');

    // A refused removal flips the star back.
    await page.route('**/api/message-bookmarks/*', (route) => route.fulfill({ status: 500, json: { ok: false, error: 'boom' } }));
    await target.locator('button.action-btn--bookmark').click();
    await expect(target.locator('button.action-btn--bookmark')).toHaveClass(/is-error/);
    await expect(target.locator('button.action-btn--bookmark')).toHaveAttribute('aria-pressed', 'true');
    expect(await headSeq()).toBe(before);
  } finally {
    await secondContext.close();
    await deleteChatViaApi(page.request, chat.id);
  }
});

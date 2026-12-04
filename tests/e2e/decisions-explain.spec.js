import { test, expect } from '@playwright/test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildScopedPanelPath } from './spa-route-helpers.js';
import {
  cretliCsrfHeaders,
  createChatViaApi,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
} from './chat-e2e-helpers.js';

/**
 * "Explain" on a decision card, in the Decisions panel and in the `decision` chat widget.
 * The e2e server has no AI provider, so the four AI sections come from a stubbed
 * `POST /api/decisions/:id/explain` response; the "AI explanations off" case runs against the
 * real endpoint and must show only the deterministic freshness line.
 */

const SECTIONS = {
  origin: 'Raised by the E2E chat.',
  about: 'Whether to keep or move the port.',
  options: 'Keep port: nothing changes. Move port: restart on another port.',
  freshness: 'The card is still current.',
};

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} prefix
 */
async function privateWorkspaceChat(page, prefix) {
  const headers = await cretliCsrfHeaders(page.request);
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  expect((await page.request.patch('/api/settings', { headers, data: { firstRunSetupDismissed: true, workspaceAddPath: root, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
  const all = await (await page.request.get('/api/workspaces?refresh=1')).json();
  const workspace = all.workspaces.find((/** @type {any} */ row) => row.folders?.some((/** @type {any} */ folder) => folder.resolvedPath === root));
  const folder = workspace.folders.find((/** @type {any} */ row) => row.resolvedPath === root);
  const chat = await createChatViaApi(page.request, { title: `${prefix}chat`, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: root });
  return { headers, root, workspace, folder, chat, query: `?workspaceFolder=${encodeURIComponent(root)}` };
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {{ chat: any, headers: Record<string, string> }} ctx
 * @param {Record<string, any>} item
 */
async function showWidgetInstance(page, { chat, headers }, item) {
  await page.route(`**/api/chat-widgets/${item.id}?*`, (route) => route.fulfill({
    json: { item: { chatId: chat.id, state: 'live', createdAt: new Date().toISOString(), createdBy: 'tool', ...item } },
  }));
  const event = { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `Widget:\ncretli-widget id=${item.id}` }] } };
  const post = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
    headers,
    data: { cursorSessionId: chat.cursorSessionId || '', events: [{ rec: { kind: 'sdk', event, createdAt: new Date().toISOString() } }] },
  });
  expect(post.ok()).toBeTruthy();
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {any} ctx
 */
async function createCard(page, ctx) {
  const created = await page.request.post(`/api/decisions/request${ctx.query}`, {
    headers: ctx.headers,
    data: {
      chatId: ctx.chat.id, title: 'E2E explain decision', idempotencyKey: `e2e-explain-${Date.now()}`, kind: 'question',
      options: [{ id: 'keep', label: 'Keep port', effect: 'Nothing changes' }, { id: 'move', label: 'Move port', effect: 'Restart on another port' }],
      recommended: 'keep', why: 'Least disruptive',
    },
  });
  expect(created.ok(), await created.text()).toBeTruthy();
  return (await created.json()).decision;
}

/**
 * @param {import('@playwright/test').Page} page
 * @param {string} decisionId
 */
async function stubAiExplanation(page, decisionId) {
  await page.route(`**/api/decisions/${decisionId}/explain*`, (route) => route.fulfill({
    json: {
      ok: true, decisionId, revision: 1,
      freshness: { stale: false, reason: '', reasons: [] },
      ai: { enabled: true, status: 'generated', sections: SECTIONS, provider: 'openrouter', model: 'test' },
    },
  }));
}

/** @param {import('@playwright/test').Locator} card */
async function expectFourSections(card) {
  const block = card.locator('[data-decision-explain]');
  await expect(block.locator('[data-decision-freshness="current"]')).toBeVisible();
  await expect(block.locator('[data-ai-label]')).toBeVisible();
  for (const key of ['origin', 'about', 'options', 'freshness']) {
    await expect(block.locator(`[data-ai-section="${key}"]`)).toContainText(SECTIONS[/** @type {keyof typeof SECTIONS} */ (key)]);
  }
}

test('Explain in the Decisions panel and the decision widget shows four AI sections with the AI label', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-explain-ai-');
  const card = await createCard(page, ctx);
  try {
    await stubAiExplanation(page, card.id);
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'decisions'));
    const panelCard = page.locator(`cr-decision-stack .card[data-card-id="${card.id}"]`);
    await expect(panelCard).toBeVisible({ timeout: 30_000 });
    await panelCard.locator('[data-decision-explain-toggle]').click();
    await expectFourSections(panelCard);

    await showWidgetInstance(page, ctx, { id: 'widget-e2e-explain', type: 'decision', props: { decision_id: card.id } });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await ensureSidebarOpen(page);
    await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${ctx.chat.id}"]`).first().click();
    await expect(page.locator('.chat-tab-pane.active')).toBeVisible();
    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();
    const widgetCard = page.locator(`.chat-tab-pane.active cr-decision-widget .card[data-card-id="${card.id}"]`);
    await expect(widgetCard).toHaveAttribute('data-decision-status', 'pending', { timeout: 30_000 });
    await widgetCard.locator('[data-decision-explain-toggle]').click();
    await expectFourSections(widgetCard);
    await page.screenshot({ path: test.info().outputPath('decision-explain.png'), fullPage: false });
  } finally {
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

test('with AI explanations off, Explain shows only the freshness check', async ({ page }) => {
  await ensureMockNewChatEnvironment(page);
  const ctx = await privateWorkspaceChat(page, 'cretli-explain-off-');
  const card = await createCard(page, ctx);
  const put = await page.request.put(`/api/decisions/explain/settings${ctx.query}`, { headers: ctx.headers, data: { enabled: false } });
  expect(put.ok(), await put.text()).toBeTruthy();
  try {
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'decisions'));
    const stack = page.locator('cr-decision-stack');
    await expect(stack.locator('[data-decision-explain-setting]')).not.toHaveAttribute('checked', /.*/);
    const panelCard = stack.locator(`.card[data-card-id="${card.id}"]`);
    await expect(panelCard).toBeVisible({ timeout: 30_000 });
    await panelCard.locator('[data-decision-explain-toggle]').click();
    const block = panelCard.locator('[data-decision-explain]');
    await expect(block.locator('[data-decision-freshness]')).toBeVisible();
    await expect(block.locator('[data-ai-summary-notice]')).toBeVisible();
    await expect(block.locator('[data-ai-section]')).toHaveCount(0);
    await expect(block.locator('[data-ai-label]')).toHaveCount(0);

    // Same in the `decision` chat widget (shared card component, real endpoint).
    await showWidgetInstance(page, ctx, { id: 'widget-e2e-explain-off', type: 'decision', props: { decision_id: card.id } });
    await page.goto(buildScopedPanelPath(ctx.workspace.workspaceKey, ctx.folder.folderKey, 'chat'));
    await ensureSidebarOpen(page);
    await page.locator(`#app-sidebar .sidebar-chat-item[data-chat-id="${ctx.chat.id}"]`).first().click();
    await expect(page.locator('.chat-tab-pane.active')).toBeVisible();
    const closeSidebar = page.locator('#sidebar-close-btn');
    if (await closeSidebar.isVisible()) await closeSidebar.click();
    const widgetCard = page.locator(`.chat-tab-pane.active cr-decision-widget .card[data-card-id="${card.id}"]`);
    await expect(widgetCard).toHaveAttribute('data-decision-status', 'pending', { timeout: 30_000 });
    await widgetCard.locator('[data-decision-explain-toggle]').click();
    const widgetBlock = widgetCard.locator('[data-decision-explain]');
    await expect(widgetBlock.locator('[data-decision-freshness]')).toBeVisible();
    await expect(widgetBlock.locator('[data-ai-summary-notice]')).toBeVisible();
    await expect(widgetBlock.locator('[data-ai-section]')).toHaveCount(0);
    await expect(widgetBlock.locator('[data-ai-label]')).toHaveCount(0);

    const stored = await (await page.request.get(`/api/decisions/${card.id}${ctx.query}`)).json();
    expect(stored.decision.revision).toBe(card.revision);
  } finally {
    await page.request.put(`/api/decisions/explain/settings${ctx.query}`, { headers: ctx.headers, data: { enabled: null } }).catch(() => {});
    await deleteChatViaApi(page.request, ctx.chat.id);
    await fs.rm(ctx.root, { recursive: true, force: true });
  }
});

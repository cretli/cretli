import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import {
  createChatViaApi,
  cretliCsrfHeaders,
  deleteChatViaApi,
  ensureMockNewChatEnvironment,
  ensureSidebarOpen,
} from './chat-e2e-helpers.js';

/**
 * Sidebar "in content" chat search (todo 0e0100ee, leaf 5 of the chat search index).
 *
 * Fixture: two real chats with 60 history events each, posted through the history API, so the chat view renders
 * real cards with `data-history-seq`. One chat lives in the repository workspace, the other in a second
 * registered workspace. The index routes are stubbed with route interception (the index itself is covered by
 * the lib/chat-search unit tests): `GET /api/chats/search` answers both live hits plus an archived chat, the
 * status route reports a running backfill and the rebuild route records its calls.
 */

test.use({ serviceWorkers: 'block' });

const EVENT_COUNT = 60;
const TARGET_INDEX = 7;
const OTHER_TARGET_INDEX = 11;

/** @param {string} tag @param {number} i */
function fixtureEvent(tag, i) {
  const filler = 'Lorem ipsum dolor sit amet, consectetur adipiscing elit. '.repeat(4);
  return i % 2 === 1
    ? { rec: { kind: 'localUser', text: `${tag} question ${i}: how do I install the APK over VPN? ${filler}` } }
    : { rec: { kind: 'sdk', event: { type: 'assistant', message: { content: [{ type: 'text', text: `${tag} answer ${i}. ${filler}` }] } } } };
}

/**
 * Create a chat with history and return the seq of one user question.
 * @param {import('@playwright/test').Page} page @param {{ title: string, tag: string, folder: string, question: number }} input
 */
async function seedChat(page, input) {
  const chat = await createChatViaApi(page.request, {
    title: input.title, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: input.folder,
  });
  const posted = await page.request.post(`/api/chats/${encodeURIComponent(chat.id)}/history`, {
    headers: await cretliCsrfHeaders(page.request),
    data: { cursorSessionId: '', events: Array.from({ length: EVENT_COUNT }, (_, i) => fixtureEvent(input.tag, i + 1)) },
  });
  expect(posted.ok()).toBeTruthy();
  const history = await (await page.request.get(`/api/chats/${encodeURIComponent(chat.id)}/history?since=0&limit=500`)).json();
  const target = history.events.find((row) => String(row?.rec?.text || '').startsWith(`${input.tag} question ${input.question}:`));
  expect(target?.seq).toBeGreaterThan(0);
  const lastSeq = Math.max(...history.events.map((row) => Number(row.seq) || 0));
  return { id: String(chat.id), seq: Number(target.seq), lastSeq };
}

/**
 * Assert the chat pane is open and scrolled to the card of `seq`.
 * @param {import('@playwright/test').Page} page @param {{ id: string, seq: number, lastSeq: number }} chat @param {string} text
 */
async function expectScrolledToSeq(page, chat, text) {
  const pane = page.locator(`.chat-tab-pane[data-chat-id="${chat.id}"]`);
  await expect(pane).toBeVisible();
  const card = pane.locator(`.sdk-rich-stream [data-history-seq="${chat.seq}"]`).first();
  await expect(card).toBeAttached({ timeout: 30_000 });
  await expect(card).toHaveClass(/sdk-rich-seq-target/);
  await expect(card).toBeInViewport();
  await expect(card).toContainText(text);
  // The view really moved: the newest event is out of view now.
  const last = pane.locator(`.sdk-rich-stream [data-history-seq="${chat.lastSeq}"]`).first();
  if (await last.count()) await expect(last).not.toBeInViewport();
}

test('sidebar content search: modes, results, filters, rebuild, scroll to seq and cross-workspace hits', async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('cretli-lang', 'pl');
    localStorage.setItem('cretli-sidebar-content', 'chats');
    localStorage.setItem('cretli-sidebar-search-mode', 'titles');
  });

  /** @type {URLSearchParams[]} */
  const searches = [];
  let rebuildCalls = 0;
  let indexStatus = { state: 'backfill', backfill_pct: 42, stale: true };
  const fixture = { home: { id: '', seq: 0, lastSeq: 0 }, other: { id: '', seq: 0, lastSeq: 0 } };
  const otherRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cretli-content-search-other-'));

  await page.route(/\/api\/chats\/search\/index\/status(\?.*)?$/, (route) => route.fulfill({
    json: { ok: true, status: { ...indexStatus, chats: 3, dirty_chats: 0 } },
  }));
  await page.route(/\/api\/chats\/search\/index\/rebuild$/, (route) => {
    expect(route.request().method()).toBe('POST');
    rebuildCalls += 1;
    indexStatus = { state: 'ready', backfill_pct: 100, stale: false };
    return route.fulfill({ json: { ok: true, result: { dirty: 3 } } });
  });
  await page.route(/\/api\/chats\/search\?/, (route) => {
    const params = new URL(route.request().url()).searchParams;
    searches.push(params);
    const hit = (chat, tag, index, workspace, title) => ({
      chat_id: chat.id, title, workspace, archived: false, last_activity_at: '2026-12-01T10:00:00.000Z', score: 10,
      matched_groups: [['apk'], ['vpn']], match: 'fts',
      hits: [{ seq: chat.seq, role: 'user', snippet: `${tag} question ${index}: how do I install the APK over VPN?`,
        pointer: `cretli-ref chat=${chat.id} seq=${chat.seq}`, trimmed: false }],
    });
    const live = hit(fixture.home, 'Fixture', TARGET_INDEX, '/ws/fixture-live', 'Fixture content search');
    const other = hit(fixture.other, 'Elsewhere', OTHER_TARGET_INDEX, otherRoot, 'Other workspace chat');
    const archived = {
      chat_id: '00000000-0000-4000-8000-00000000a7c1', title: 'Old archived VPN chat',
      workspace: '/ws/fixture-archive.code-workspace', archived: true, last_activity_at: '2026-06-01T10:00:00.000Z',
      score: 4.2, matched_groups: [['vpn']], match: 'fts',
      hits: [{ seq: 3, role: 'assistant', snippet: 'Archived answer about the VPN tunnel', pointer: 'cretli-ref chat=x seq=3', trimmed: true }],
    };
    const items = params.get('archived') === 'exclude' ? [live, other] : [live, other, archived];
    return route.fulfill({
      json: { ok: true, untrusted: true, items, next_cursor: null, total: items.length, index_status: indexStatus },
    });
  });

  // Configured install with a never-used OpenCode key, so chats can be created without a provider.
  await ensureMockNewChatEnvironment(page);
  const headers = await cretliCsrfHeaders(page.request);
  expect((await page.request.patch('/api/settings', { headers, data: { workspaceAddPath: otherRoot, workspaceAddAs: 'folder' } })).ok()).toBeTruthy();
  const created = [];
  try {
    fixture.home = await seedChat(page, { title: 'Fixture content search', tag: 'Fixture', folder: process.cwd(), question: TARGET_INDEX });
    created.push(fixture.home.id);
    fixture.other = await seedChat(page, { title: 'Other workspace chat', tag: 'Elsewhere', folder: otherRoot, question: OTHER_TARGET_INDEX });
    created.push(fixture.other.id);

    // Reload so the chat list carries the fixture chats.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.locator('#chat-panel')).toBeVisible();
    expect(await ensureSidebarOpen(page)).toBeTruthy();

    const input = page.locator('#sidebar-search input');
    const modes = page.locator('#sidebar-search-modes');
    const panel = page.locator('#sidebar-content-search');

    // Title mode first: the query filters the list.
    await page.locator('#sidebar-search-btn').click();
    await expect(modes).toBeVisible();
    await expect(input).toHaveAttribute('placeholder', 'Szukaj czatów');
    await input.fill('Fixture content');
    await expect(page.locator(`#sidebar-chat-body .sidebar-chat-item[data-chat-id="${fixture.home.id}"]`).first()).toBeVisible();

    // Mode switch: content mode has its own (empty) query, placeholder and aria label; the panel replaces the list.
    await modes.getByRole('button', { name: 'W treści' }).click();
    await expect(panel).toBeVisible();
    await expect(page.locator('#sidebar-chat-body')).toBeHidden();
    await expect(input).toHaveValue('');
    await expect(input).toHaveAttribute('placeholder', 'Szukaj w treści czatów');
    await expect(input).toHaveAttribute('aria-label', 'Szukaj w treści czatów');

    // Index status from the status route: building with progress.
    await expect(panel.locator('.sidebar-content-search-status-text')).toHaveText('Indeks się buduje 42%');

    // Typing keeps the content query (no reset from the title search) and shows results.
    await input.pressSequentially('apk vpn', { delay: 30 });
    await expect(input).toHaveValue('apk vpn');
    await expect(input).toHaveAttribute('placeholder', 'Szukaj w treści czatów');
    await expect(input).toHaveAttribute('aria-label', 'Szukaj w treści czatów');
    const items = panel.locator('.sidebar-content-search-item');
    await expect(items).toHaveCount(3);
    await expect(input).toHaveValue('apk vpn');
    expect(searches.at(-1)?.get('q')).toBe('apk vpn');
    expect(searches.at(-1)?.get('archived')).toBe('include');

    // Switching back to titles restores the title query and its placeholder; and back again restores content.
    await modes.getByRole('button', { name: 'Tytuły' }).click();
    await expect(input).toHaveValue('Fixture content');
    await expect(input).toHaveAttribute('placeholder', 'Szukaj czatów');
    await expect(input).toHaveAttribute('aria-label', 'Szukaj czatów');
    await expect(panel).toBeHidden();
    await expect(page.locator(`#sidebar-chat-body .sidebar-chat-item[data-chat-id="${fixture.home.id}"]`).first()).toBeVisible();
    await modes.getByRole('button', { name: 'W treści' }).click();
    await expect(input).toHaveValue('apk vpn');
    await expect(input).toHaveAttribute('placeholder', 'Szukaj w treści czatów');
    await expect(input).toHaveAttribute('aria-label', 'Szukaj w treści czatów');
    await expect(items).toHaveCount(3);

    // Results with snippet, workspace and the archive marker.
    const liveItem = items.filter({ hasText: 'Fixture content search' });
    await expect(liveItem.locator('.sidebar-content-search-snippet')).toContainText(`Fixture question ${TARGET_INDEX}: how do I install the APK over VPN?`);
    await expect(liveItem.locator('.sidebar-content-search-workspace')).toHaveText('fixture-live');
    await expect(liveItem.locator('.sidebar-content-search-archived')).toHaveCount(0);
    const archivedItem = items.filter({ hasText: 'Old archived VPN chat' });
    await expect(archivedItem.locator('.sidebar-content-search-archived')).toHaveText('Zarchiwizowany');
    await expect(archivedItem.locator('.sidebar-content-search-workspace')).toHaveText('fixture-archive');
    await page.screenshot({ path: testInfo.outputPath('sidebar-content-search.png') });

    // Archive filter: unchecking sends archived=exclude and drops the archived chat.
    const archiveToggle = panel.getByRole('checkbox', { name: 'Archiwum' });
    await expect(archiveToggle).toBeChecked();
    await archiveToggle.uncheck();
    await expect(items).toHaveCount(2);
    expect(searches.at(-1)?.get('archived')).toBe('exclude');
    // All workspaces switches the scope.
    await panel.getByRole('checkbox', { name: 'Wszystkie workspace’y' }).check();
    await expect.poll(() => searches.at(-1)?.get('scope')).toBe('all');

    // Rebuild only calls the admin route; the status is refreshed afterwards.
    await panel.getByRole('button', { name: 'Przebuduj' }).click();
    await expect.poll(() => rebuildCalls).toBe(1);
    await expect(panel.locator('.sidebar-content-search-status-text')).toHaveText('Indeks gotowy · Przebudowa rozpoczęta');

    // Click on a hit: the chat opens and its history is scrolled to the matched seq.
    await liveItem.locator(`.sidebar-content-search-hit[data-seq="${fixture.home.seq}"]`).click();
    await expectScrolledToSeq(page, fixture.home, `Fixture question ${TARGET_INDEX}`);
    const trigger = page.locator('#header-workspace-trigger');
    const homeFolder = await trigger.getAttribute('data-workspace-folder');
    expect(homeFolder).not.toBe(otherRoot);

    // A hit from another workspace switches the workspace first, then opens the chat and scrolls to its seq.
    await ensureSidebarOpen(page);
    const otherItem = items.filter({ hasText: 'Other workspace chat' });
    await otherItem.locator(`.sidebar-content-search-hit[data-seq="${fixture.other.seq}"]`).click();
    await expect(trigger).toHaveAttribute('data-workspace-folder', otherRoot);
    await expectScrolledToSeq(page, fixture.other, `Elsewhere question ${OTHER_TARGET_INDEX}`);
    await expect(panel.locator('[role="alert"]')).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('sidebar-content-search-opened.png') });
  } finally {
    for (const id of created) await deleteChatViaApi(page.request, id);
    await fs.rm(otherRoot, { recursive: true, force: true });
  }
});

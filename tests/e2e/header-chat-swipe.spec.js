import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { createChatViaApi, deleteChatViaApi, ensureMockNewChatEnvironment, ensureSidebarOpen } from './chat-e2e-helpers.js';

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import { createSidebarView } from './app_front/features/sidebar/sidebarView.js';
      import { createHeaderContextTitle } from './app_front/app/appShell/headerContextTitle.js';
      import { writeViewMode } from './app_front/features/sidebar/state/sidebarPersistence.js';
      import { writeSidebarSortMode, writeSidebarOnlyFavoritesFlag, writeSidebarFavoritesFirstFlag } from './app_front/features/sidebar/sidebarListSort.js';
      window.headerSwipeModules = { createSidebarView, createHeaderContextTitle, writeViewMode, writeSidebarSortMode, writeSidebarOnlyFavoritesFlag, writeSidebarFavoritesFirstFlag };
    `,
  },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;

test.use({ serviceWorkers: 'block' });

async function fixture(page) {
  await page.route('**/__header-swipe', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <link rel="stylesheet" href="/dist/app/index.css">
    <style>#header-context-title { position:fixed;top:180px;left:20px;width:320px;height:36px; }</style>
    <span id="header-context-title" class="header-context-title"></span>
    <button id="header-workspace-trigger" data-workspace-file="/acme" data-workspace-folder="/acme" hidden></button>
    <aside id="app-sidebar" hidden><div id="sidebar-search-row"><input id="sidebar-search"></div><div id="sidebar-chat-body" class="sidebar-body"></div></aside>
    <script src="/__header-swipe.js"></script>` }));
  await page.route('**/__header-swipe.js', (route) => route.fulfill({ contentType: 'text/javascript', body: bundle }));
  await page.addInitScript(() => {
    localStorage.clear();
    localStorage.setItem('cretli-haptics', '1');
    window.ticks = [];
    Object.defineProperty(navigator, 'vibrate', { value: () => { window.ticks.push(1); return true; } });
  });
  await page.goto('/__header-swipe');
  await page.waitForFunction(() => window.headerSwipeModules);
  await page.evaluate(() => {
    const m = window.headerSwipeModules;
    const workspaces = [
      { sidebarKey: '/acme', workspaceFile: '/acme', name: 'Acme', icon: '🚀', color: 'blue' },
      { sidebarKey: '/example', workspaceFile: '/example', name: 'Example', icon: '📚', color: 'green' },
    ];
    const chats = [
      { id: 'a', title: 'Zulu', workspaceFile: '/acme', workspaceFolder: '/acme', lastSeenAt: '2026-11-20T00:00:00Z' },
      { id: 'b', title: 'Keep Beta', workspaceFile: '/acme', workspaceFolder: '/acme', lastSeenAt: '2026-11-19T00:00:00Z' },
      { id: 'c', title: 'Alpha', workspaceFile: '/acme', workspaceFolder: '/acme', lastSeenAt: '2026-11-18T00:00:00Z' },
      { id: 'd', title: 'Keep Delta', workspaceFile: '', workspaceFolder: '/example', lastSeenAt: '2026-11-17T00:00:00Z' },
      { id: 'e', title: 'Charlie', workspaceFile: '/example', workspaceFolder: '/example', lastSeenAt: '2026-11-16T00:00:00Z' },
    ];
    let active = 'a';
    window.selected = [];
    window.homeClicks = 0;
    m.writeViewMode('all');
    m.writeSidebarFavoritesFirstFlag(false);
    const sidebar = m.createSidebarView({
      getWorkspaces: () => workspaces, getChats: () => chats, getActiveChatId: () => active,
      getActiveWorkspaceFile: () => chats.find((chat) => chat.id === active).workspaceFile,
      getActiveWorkspaceFolder: () => chats.find((chat) => chat.id === active).workspaceFolder,
      getPreferredWorkspaceFolder: (key) => key,
      chatFavorites: { isFavorite: (id) => ['b', 'd'].includes(id) },
      resolveChatState: () => 'idle', getTerminalStateMeta: () => ({ tone: 'idle', label: 'Idle' }),
      escapeHtml: (value) => String(value || ''), selectChat: () => {}, switchWorkspace: async () => true,
    });
    const header = m.createHeaderContextTitle({
      getActiveChatId: () => active, getChats: () => chats,
      getWorkspaces: () => workspaces, getPreferredWorkspaceFolder: (key) => key,
      getChatNavigationIds: () => sidebar.getChatNavigationIds(),
      selectChat: (id) => {
        active = id;
        window.selected.push(id);
        chats.find((chat) => chat.id === id).lastSeenAt = new Date().toISOString();
        sidebar.forceRerender();
        header.refresh();
      },
      onActivate: () => window.homeClicks++,
    });
    sidebar.init();
    header.refresh();
    window.swipeFixture = {
      ids: () => sidebar.getChatNavigationIds(),
      configure: ({ mode = 'all', sort = 'created', favorites = false, id = 'a' }) => {
        active = id;
        m.writeViewMode(mode); m.writeSidebarSortMode(sort); m.writeSidebarOnlyFavoritesFlag(favorites);
        sidebar.forceRerender(); header.refresh(); window.selected = []; window.ticks = [];
      },
    };
  });
}

async function drag(page, touch, positions, { cancel = false, horizontal = false } = {}) {
  const title = page.locator('#header-context-title');
  const rect = await title.boundingBox();
  const start = { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  const session = touch ? await page.context().newCDPSession(page) : null;
  try {
    if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
    else { await page.mouse.move(start.x, start.y); await page.mouse.down(); }
    for (const distance of positions) {
      const point = { x: start.x + (horizontal ? distance : 0), y: start.y + (horizontal ? 0 : distance) };
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, id: 1 }] });
      else await page.mouse.move(point.x, point.y);
    }
    if (session) await session.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
    else await page.mouse.up();
  } finally { await session?.detach(); }
}

for (const touch of [false, true]) test.describe(`header chat navigation with ${touch ? 'touch' : 'mouse'}`, () => {
  test.use({ hasTouch: touch, isMobile: touch, viewport: { width: 390, height: 844 } });

  test('uses sidebar modes, filters and sort with the drawer closed and keeps each drag order stable', async ({ page }) => {
    await fixture(page);
    await expect(page.locator('#app-sidebar')).toBeHidden();
    await expect(page.locator('#header-context-title .header-context-workspace')).toHaveText('🚀');
    await expect(page.locator('#header-context-title .header-context-chat')).toHaveText('Zulu');
    await expect(page.locator('#header-context-title')).toHaveAttribute('aria-label', 'Acme · Zulu');
    await expect(page.locator('#header-context-title')).toHaveAttribute('title', 'Acme · Zulu');
    await expect(page.locator('#header-context-title .header-context-name')).toHaveText('Acme');
    await expect(page.locator('#header-context-title .header-context-name')).toBeVisible();
    await page.setViewportSize({ width: 1024, height: 844 });
    await expect(page.locator('#header-context-title .header-context-name')).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => window.swipeFixture.ids())).toEqual(['a', 'b', 'c', 'd', 'e']);
    await drag(page, touch, [-14, -28, -42, -28, -14, 0, 56]);
    expect(await page.evaluate(() => window.selected)).toEqual(['b', 'c', 'd', 'c', 'b', 'a']);
    expect(await page.evaluate(() => window.ticks.length)).toBe(6);
    expect(await page.evaluate(() => window.homeClicks)).toBe(0);
    await expect(page.locator('#header-context-title')).not.toHaveClass(/is-chat-swiping/);

    await page.evaluate(() => window.swipeFixture.configure({ mode: 'workspaces', sort: 'title', id: 'c' }));
    expect(await page.evaluate(() => window.swipeFixture.ids())).toEqual(['c', 'b', 'a', 'e', 'd']);
    await drag(page, touch, [-14, -28, -42, -56, -70]);
    expect(await page.evaluate(() => window.selected)).toEqual(['b', 'a', 'e', 'd']);
    expect(await page.evaluate(() => window.ticks.length)).toBe(4);
    await expect(page.locator('#header-context-title .header-context-workspace')).toHaveText('📚');
    await expect(page.locator('#header-context-title')).toHaveAttribute('aria-label', 'Example · Keep Delta');

    await page.evaluate(() => window.swipeFixture.configure({ mode: 'workspaces', sort: 'title', favorites: true, id: 'b' }));
    expect(await page.evaluate(() => window.swipeFixture.ids())).toEqual(['b', 'd']);
    await drag(page, touch, [-14]);
    expect(await page.evaluate(() => window.selected)).toEqual(['d']);
    await page.evaluate(() => window.swipeFixture.configure({ mode: 'workspaces', sort: 'title' }));
    await page.locator('#sidebar-search').evaluate((input) => { input.value = 'Keep'; input.dispatchEvent(new Event('input', { bubbles: true })); });
    await expect.poll(() => page.evaluate(() => window.swipeFixture.ids())).toEqual(['b', 'd']);
    await drag(page, touch, [-28]);
    expect(await page.evaluate(() => window.selected)).toEqual([]);
    await expect(page.locator('#app-sidebar')).toBeHidden();
  });

  test('ignores short or sideways gestures, consumes drag clicks and resets after cancellation', async ({ page }) => {
    await fixture(page);
    await drag(page, touch, [6], { cancel: true });
    await drag(page, touch, [30], { horizontal: true, cancel: true });
    expect(await page.evaluate(() => window.selected)).toEqual([]);
    await drag(page, touch, [-14], { cancel: touch });
    expect(await page.evaluate(() => window.selected)).toEqual(['b']);
    await expect(page.locator('#header-context-title')).not.toHaveClass(/is-chat-swiping/);
    await drag(page, touch, [-14]);
    expect(await page.evaluate(() => window.selected.length)).toBe(2);
    const clicks = await page.evaluate(() => window.homeClicks);
    await page.locator('#header-context-title').click();
    expect(await page.evaluate(() => window.homeClicks)).toBe(clicks + 1);
  });

  test('the application header selects the adjacent chat and updates its route without opening the sidebar', async ({ page }) => {
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(() => {
      localStorage.setItem('cretli-sidebar-view-mode', 'workspaces');
      localStorage.setItem('cretli-sidebar-sort-mode', 'title');
      localStorage.setItem('cretli-sidebar-favorites-first', '0');
      localStorage.setItem('cretli-sidebar-open', '0');
      localStorage.setItem('cretli-sidebar-pinned', '0');
    });
    await ensureMockNewChatEnvironment(page);
    const created = [];
    try {
      for (const title of ['Header swipe Alpha', 'Header swipe Beta']) created.push(await createChatViaApi(page.request, {
        title, transport: 'opencode', model: 'opencode/mock-model', workspaceFolder: process.cwd(),
      }));
      await page.goto(`/?panel=chat&chat=${created[1].id}`);
      const title = page.locator('#header-context-title');
      await expect(title).toContainText('Header swipe Beta');
      await expect(title.locator('.header-context-workspace')).toBeVisible();
      await expect(title.locator('.header-context-chat')).toHaveText('Header swipe Beta');
      await ensureSidebarOpen(page);
      for (const chat of created) await expect(page.locator(`#sidebar-chat-body .sidebar-chat-item[data-chat-id="${chat.id}"]`).first()).toBeVisible();
      await page.locator('#sidebar-close-btn').click();
      await expect(page.locator('#app-sidebar')).toBeHidden();
      await drag(page, touch, [17]);
      expect(errors).toEqual([]);
      await expect(title).toContainText('Header swipe Alpha');
      await expect.poll(() => new URL(page.url()).searchParams.get('chat')).toBe(created[0].id);
      await drag(page, touch, [17]);
      await expect(title).toContainText('Header swipe Alpha');
      await drag(page, touch, [-17]);
      await expect(title).toContainText('Header swipe Beta');
      await expect.poll(() => new URL(page.url()).searchParams.get('chat')).toBe(created[1].id);
      await expect(page.locator('#app-sidebar')).toBeHidden();
    } finally {
      for (const chat of created) await deleteChatViaApi(page.request, chat.id);
    }
  });
});

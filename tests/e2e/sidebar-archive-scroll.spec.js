import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import './app_front/features/sidebar/cr-sidebar-archive-group.js';
      import { beginSidebarArchiveGroupPass, endSidebarArchiveGroupPass, registerSidebarArchiveGroup } from './app_front/features/sidebar/sidebarArchiveGroupPass.js';
      import { captureSidebarFocusInfo, restoreSidebarFocus } from './app_front/features/sidebar/sidebarArchiveSidebarFocus.js';
      import { createSidebarRender } from './app_front/features/sidebar/views/sidebarRender.js';
      window.archiveScrollHarness = { beginSidebarArchiveGroupPass, endSidebarArchiveGroupPass, registerSidebarArchiveGroup, captureSidebarFocusInfo, restoreSidebarFocus, createSidebarRender };
    `,
  },
  bundle: true, write: false, format: 'iife', platform: 'browser',
}).outputFiles[0].text;

test.use({ serviceWorkers: 'block' });

async function fixture(page) {
  await page.route('**/__archive-scroll', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><style>
      .sidebar-body { height: 260px; overflow: auto; }
      .sidebar-chat-item { height: 32px; }
      cr-sidebar-chat-row { display: contents; }
    </style><div class="sidebar-body"><ul class="sidebar-chat-list"></ul></div>
    <script src="/__archive-scroll.js"></script>`,
  }));
  await page.route('**/__archive-scroll.js', (route) => route.fulfill({ contentType: 'text/javascript', body: bundle }));
  await page.goto('/__archive-scroll');
  await page.waitForFunction(() => window.archiveScrollHarness);
  await page.evaluate(async () => {
    const h = window.archiveScrollHarness;
    h.paint = async () => {
      for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
    };
    h.body = document.querySelector('.sidebar-body');
    for (let index = 0; index < 50; index++) {
      const row = document.createElement('li');
      row.className = 'sidebar-chat-item';
      row.dataset.chatId = `live-${index}`;
      row.tabIndex = -1;
      row.textContent = `Live ${index}`;
      h.body.querySelector('ul').append(row);
    }
    h.rows = Array.from({ length: 100 }, (_, index) => ({
      chat: { id: `arch-${index}`, title: `Archived ${index}`, archivedAt: '2026-01-01' },
      level: 0, isLastChild: true, parentId: '', continuationLevels: [],
    }));
    h.register = (activeChatId = '') => {
      h.beginSidebarArchiveGroupPass();
      h.registerSidebarArchiveGroup('example', {
        sidebarKey: 'example', count: h.rows.length, openSection: true,
        activeChatId, archiveTree: h.rows, deps: {
          t: (key) => key, escapeHtml: (value) => String(value || ''),
          canPinChatToUrl: () => false, resolveSidebarHarnessIcon: () => '',
          resolveChatState: () => 'idle', getTerminalStateMeta: () => ({ tone: 'idle', label: 'Idle' }),
        },
      });
      h.endSidebarArchiveGroupPass();
    };
    h.register();
    h.group = document.createElement('cr-sidebar-archive-group');
    h.group.setAttribute('sidebar-key', 'example');
    h.body.append(h.group);
    h.render = h.createSidebarRender({});
    await h.paint();
    h.body.scrollTop = 0;
    await h.paint();
  });
  await expect(page.locator('.sidebar-archive-list .sidebar-chat-item').first()).toBeAttached({ timeout: 3000 });
}

for (const scrollTop of [0, 320]) {
  test(`archiving a live row preserves sidebar scroll ${scrollTop} without a focused row`, async ({ page }) => {
    await fixture(page);
    const after = await page.evaluate(async (offset) => {
      const h = window.archiveScrollHarness;
      h.body.scrollTop = offset;
      await h.paint();
      h.body.querySelector('[data-chat-id="live-0"]').remove();
      h.rows.push({ chat: { id: 'live-0', title: 'Just archived', archivedAt: '2026-01-02' }, level: 0 });
      h.register('live-0');
      h.group.requestUpdate();
      h.render.scheduleSidebarFocusAndScrollRestore(h.body, null, offset);
      await h.paint();
      return h.body.scrollTop;
    }, scrollTop);
    expect(after).toBe(scrollTop);
  });
}

test('restoring focus after archiving a live row does not reveal its new archive location', async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const h = window.archiveScrollHarness;
    const row = h.body.querySelector('[data-chat-id="live-0"]');
    row.focus({ preventScroll: true });
    const info = h.captureSidebarFocusInfo(h.body);
    row.remove();
    h.rows.push({ chat: { id: 'live-0', title: 'Just archived', archivedAt: '2026-01-02' }, level: 0 });
    h.register();
    h.group.requestUpdate();
    await h.paint();
    h.body.scrollTop = 0;
    h.restoreSidebarFocus(h.body, info);
    await h.paint();
    return { scrollTop: h.body.scrollTop, focused: document.activeElement?.dataset.chatId || '' };
  });
  expect(result.scrollTop).toBe(0);
  expect(result.focused).not.toBe('live-0');
});

test('focus originally inside the archive still restores an off-window keyboard target', async ({ page }) => {
  await fixture(page);
  const result = await page.evaluate(async () => {
    const h = window.archiveScrollHarness;
    await h.group.revealLogicalIndex(99, { focus: true });
    await h.paint();
    const info = h.captureSidebarFocusInfo(h.body);
    h.body.scrollTop = 0;
    await h.paint();
    h.restoreSidebarFocus(h.body, info);
    await h.paint();
    return { scrollTop: h.body.scrollTop, focused: document.activeElement?.dataset.chatId || '' };
  });
  expect(result.scrollTop).toBeGreaterThan(0);
  expect(result.focused).toBe('arch-99');
});

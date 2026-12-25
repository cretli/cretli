/**
 * Settings navigation in layout B: the eight scenarios of the design report,
 * back/forward and reload, focus around the phone menu button, the unsaved
 * changes dialog and old addresses.
 */
import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage, ensureSidebarOpen } from '../e2e/chat-e2e-helpers.js';
import { ensureScopedRouteContext, buildScopedPanelPath, cretliCsrfHeaders } from '../e2e/spa-route-helpers.js';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

async function openSettings(browser, { width = 1280, height = 900, lang = 'pl', theme = 'cretli-dark', tab = '' } = {}) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: width < 768, hasTouch: width < 768, serviceWorkers: 'block' });
  await context.addInitScript(([l, th]) => {
    localStorage.setItem('cretli-lang', l);
    localStorage.setItem('cretli-theme', th);
  }, [lang, theme]);
  const page = await context.newPage();
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  const path = (id) => buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'settings', id);
  await page.goto(path(tab));
  await expect(page.locator('#settings-panel.active')).toBeVisible();
  return { context, page, path, scope };
}

const activeTab = (page) => page.locator('#settings-panel');
const node = (page, id) => page.locator(`#sidebar-settings-tree [data-settings-node="${id}"]`);
const dialog = (page) => page.locator('#settings-unsaved-dialog');
const expectTab = (page, id) => expect(activeTab(page)).toHaveAttribute('data-active-settings-tab', id);

/** Click tree nodes in order; each click is one activation of the report. */
async function walk(page, ids) {
  for (const id of ids) await node(page, id).click();
}

/** Open another settings leaf the way the user does it on a docked sidebar. */
async function openLeaf(page, branch, leaf) {
  expect(await ensureSidebarOpen(page)).toBe(true);
  if (await node(page, branch).getAttribute('aria-expanded') !== 'true') await node(page, branch).click();
  await node(page, leaf).click();
}

test('the eight scenarios of the report reach their editor from the collapsed tree', async ({ browser }, testInfo) => {
  const { context, page, path } = await openSettings(browser);
  const reset = async () => {
    await page.goto(path(''));
    expect(await ensureSidebarOpen(page)).toBe(true);
    await expect(page.locator('#sidebar-settings-tree [aria-expanded="true"]')).toHaveCount(0);
  };
  try {
    await test.step('1: missing key (3 activations)', async () => {
      await reset();
      await walk(page, ['harness', 'harness-provider-keys']);
      await page.locator('#settings-harness-picker').getByRole('option', { name: 'OpenRouter' }).click();
      await expectTab(page, 'harness-openrouter-keys');
      await expect(page.locator('#settings-harness-context')).toContainText('OpenRouter');
    });
    await test.step('2: default harness of new chats (2)', async () => {
      await reset();
      await walk(page, ['harness-overview-general']);
      await expectTab(page, 'harness');
    });
    await test.step('3: reviewer policy of a folder (2)', async () => {
      await reset();
      await walk(page, ['delegations', 'delegations-review']);
      await expectTab(page, 'delegations-review');
      await expect(page.locator('#settings-delegation-review-root [data-reviewer-policy="code"]')).toBeVisible();
    });
    await test.step('4: Watcher settings of a folder (2)', async () => {
      await reset();
      await walk(page, ['watcher', 'watcher-settings']);
      await expectTab(page, 'watcher-settings');
      await expect(page.locator('#settings-watcher-root')).toBeVisible();
    });
    await test.step('5: title model (2)', async () => {
      await reset();
      await walk(page, ['chat', 'chat-titles']);
      await expectTab(page, 'chat-titles');
    });
    await test.step('6: active global exception (1)', async () => {
      await reset();
      await walk(page, ['harness-overview-roles']);
      await expectTab(page, 'harness-overview-roles');
      await expect(page.locator('#model-usage-overview-section')).toBeVisible();
      await expect(page.locator('#harness-model-role-config-section')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('scenario-6-exceptions.png'), fullPage: true });
    });
    await test.step('7: no candidate, diagnostics (2)', async () => {
      await reset();
      await walk(page, ['diagnostics', 'diagnostics-models']);
      await expectTab(page, 'harness-overview-diagnostics');
      await expect(page.locator('#harness-diagnostics-section')).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath('scenario-7-diagnostics.png') });
    });
    await test.step('8: phrase and Enter (1), old address (0)', async () => {
      await reset();
      const search = page.locator('#sidebar-settings-search input');
      await search.fill('klucze Claude');
      await search.press('Enter');
      await expectTab(page, 'harness-claude-keys');
      await page.goto(path('harness-codex'));
      await expectTab(page, 'harness-codex-keys');
    });
  } finally {
    await context.close();
  }
});

test('old addresses still open their pages', async ({ browser }) => {
  const { context, page, path } = await openSettings(browser);
  try {
    for (const [address, tab] of [
      ['harness-claude', 'harness-claude-keys'],
      ['harness', 'harness'],
      ['harness-overview-roles', 'harness-overview-roles'],
      ['harness-overview-statistics', 'harness-overview-statistics'],
      ['delegations', 'delegations'],
      ['watcher', 'watcher'],
      ['accounts', 'accounts'],
    ]) {
      await page.goto(path(address));
      await expectTab(page, tab);
    }
  } finally {
    await context.close();
  }
});

test('back, forward and reload keep the open settings page', async ({ browser }) => {
  const { context, page } = await openSettings(browser, { tab: 'chat-titles' });
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    await openLeaf(page, 'delegations', 'delegations-limits');
    await expectTab(page, 'delegations-limits');
    await page.goBack();
    await expectTab(page, 'chat-titles');
    await expect(node(page, 'chat-titles')).toHaveAttribute('aria-current', 'page');
    await page.goForward();
    await expectTab(page, 'delegations-limits');
    await page.reload();
    await expectTab(page, 'delegations-limits');
    await expect(node(page, 'delegations-limits')).toHaveAttribute('aria-current', 'page');
  } finally {
    await context.close();
  }
});

test('leaving a form with unsaved changes asks first (delegation reviewers)', async ({ browser }, testInfo) => {
  const { context, page } = await openSettings(browser, { tab: 'chat-titles' });
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    await openLeaf(page, 'delegations', 'delegations-limits');
    const box = page.locator('#settings-delegation-limits-root cr-checkbox[data-delegation-field="auto_verify_handoff"]');
    await expect(box).toBeVisible();
    const before = await box.evaluate((el) => /** @type {any} */ (el).checked);
    const checked = () => box.evaluate((el) => /** @type {any} */ (el).checked);

    await box.click();
    await openLeaf(page, 'chat', 'chat-titles');
    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).locator('[data-unsaved="stay"] button')).toBeFocused();
    await page.screenshot({ path: testInfo.outputPath('unsaved-dialog-1280.png') });
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);
    // One Escape closes the dialog only, not the settings drawer behind it.
    await expect(node(page, 'delegations-limits')).toBeVisible();
    await expectTab(page, 'delegations-limits');
    expect(await checked()).toBe(!before);

    // Browser back is guarded too, and "stay" restores the address.
    await page.goBack();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).locator('[data-unsaved="stay"]').click();
    await expect(page).toHaveURL(/delegations-limits\?/);
    await expectTab(page, 'delegations-limits');

    await openLeaf(page, 'chat', 'chat-titles');
    await dialog(page).locator('[data-unsaved="discard"]').click();
    await expectTab(page, 'chat-titles');
    await openLeaf(page, 'delegations', 'delegations-limits');
    await expect.poll(checked).toBe(before);

    // Toggling back is not a change.
    await box.click();
    await box.click();
    await openLeaf(page, 'chat', 'chat-titles');
    await expectTab(page, 'chat-titles');
    await expect(dialog(page)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test('generic and own-draft forms: model list, LAN address, quick commands, workspace', async ({ browser }) => {
  const { context, page } = await openSettings(browser, { tab: 'chat-titles' });
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    const leave = () => openLeaf(page, 'chat', 'chat-titles');
    const noPrompt = async () => {
      await expectTab(page, 'chat-titles');
      await expect(dialog(page)).toHaveCount(0);
    };

    await test.step('untouched forms never prompt', async () => {
      for (const [branch, leaf] of [['connection', 'connection-general'], ['chat', 'chat-quick-commands'], ['chat', 'chat-quick-replies'], ['connection', 'connection-network'], ['delegations', 'delegations-models'], ['workspace', 'workspace']]) {
        if (branch === leaf) await node(page, leaf).click();
        else await openLeaf(page, branch, leaf);
        await page.waitForTimeout(800);
        await leave();
        await noPrompt();
      }
    });

    await test.step('model list: discard restores the checkboxes', async () => {
      await openLeaf(page, 'harness', 'harness-provider-models');
      await expectTab(page, 'harness-sdk-models');
      const boxes = page.locator('#chat-model-settings-list input[type="checkbox"]');
      await expect(boxes.first()).toBeVisible();
      const before = await boxes.first().isChecked();
      await boxes.first().click();
      await leave();
      await expect(dialog(page)).toBeVisible();
      await dialog(page).locator('[data-unsaved="discard"]').click();
      await expectTab(page, 'chat-titles');
      await openLeaf(page, 'harness', 'harness-provider-models');
      await expect(boxes.first()).toBeChecked({ checked: before });
      await leave();
      await noPrompt();
    });

    await test.step('LAN address: a successful Save clears the mark', async () => {
      await openLeaf(page, 'connection', 'connection-general');
      const input = page.locator('#lan-host-input input');
      await input.fill('192.0.2.10');
      await leave();
      await expect(dialog(page)).toBeVisible();
      await dialog(page).locator('[data-unsaved="stay"]').click();
      await expect(input).toHaveValue('192.0.2.10');
      await page.locator('#lan-save-btn').click();
      await expect(page.locator('#lan-save-status')).not.toBeEmpty();
      await leave();
      await noPrompt();
    });

    await test.step('quick commands: exact comparison with the saved list', async () => {
      await openLeaf(page, 'chat', 'chat-quick-commands');
      const input = page.locator('#quick-commands-input');
      const area = (await input.evaluate((el) => el.localName)) === 'textarea' ? input : input.locator('textarea');
      const saved = await area.inputValue();
      await area.fill(`${saved}\nnpm test`);
      await leave();
      await dialog(page).locator('[data-unsaved="discard"]').click();
      await openLeaf(page, 'chat', 'chat-quick-commands');
      await expect(area).toHaveValue(saved);
    });

    await test.step('reload with a draft asks through the browser', async () => {
      await openLeaf(page, 'connection', 'connection-general');
      await page.locator('#lan-host-input input').fill('192.0.2.99');
      const prompted = page.waitForEvent('dialog');
      const reload = page.evaluate(() => { setTimeout(() => location.reload(), 0); });
      const native = await prompted;
      expect(native.type()).toBe('beforeunload');
      await native.dismiss();
      await reload;
      await expect(page.locator('#lan-host-input input')).toHaveValue('192.0.2.99');
    });
  } finally {
    await context.close();
  }
});

test('switching the folder or workspace with a draft asks before anything changes', async ({ browser }) => {
  const { context, page, scope } = await openSettings(browser, { tab: 'delegations-limits' });
  try {
    const folder = fs.mkdtempSync(nodePath.join(process.env.WORKSPACES_SCAN_DIR || os.tmpdir(), 'settings-switch-ws-'));
    const seeded = await page.request.patch('/api/settings', {
      headers: await cretliCsrfHeaders(page.request),
      data: { workspaceAddPath: folder, workspaceAddAs: 'folder' },
    });
    expect(seeded.ok()).toBe(true);
    const list = await page.request.get('/api/workspaces?refresh=1&scan=1&sync=1').then((response) => response.json());
    const second = list.workspaces.find((row) => row.workspaceDir === folder);
    await page.reload();
    const header = page.locator('#header-workspace-trigger');
    const headerState = () => header.evaluate((el) => [el.dataset.workspaceFile, el.dataset.workspaceFolder, el.textContent.trim()]);
    const box = page.locator('#settings-delegation-limits-root cr-checkbox[data-delegation-field="auto_verify_handoff"]');
    await expect(box).toBeVisible();
    const before = await box.evaluate((el) => /** @type {any} */ (el).checked);
    await box.click();
    const shown = await headerState();
    const url = page.url();
    const requestSwitch = () => page.evaluate(([file, dir]) => {
      window.dispatchEvent(new CustomEvent('cretli-request-workspace', { detail: { workspaceFile: file, workspaceFolder: dir } }));
    }, [second.workspaceFile || second.id, folder]);

    await requestSwitch();
    await expect(dialog(page)).toBeVisible();
    await dialog(page).locator('[data-unsaved="stay"]').click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await headerState()).toEqual(shown);
    expect(page.url()).toBe(url);
    expect(await box.evaluate((el) => /** @type {any} */ (el).checked)).toBe(!before);

    await requestSwitch();
    await dialog(page).locator('[data-unsaved="discard"]').click();
    await expect.poll(async () => (await headerState())[1]).toBe(folder);
    await expect(page).not.toHaveURL(new RegExp(scope.workspaceKey));
  } finally {
    await context.close();
  }
});

test('in-card Save buttons are guarded, reverting is clean and only their own save counts', async ({ browser }) => {
  const { context, page } = await openSettings(browser, { tab: 'chat-titles' });
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    const leave = () => openLeaf(page, 'chat', 'chat-titles');
    const noPrompt = async () => {
      await expectTab(page, 'chat-titles');
      await expect(dialog(page)).toHaveCount(0);
    };
    const stay = async () => {
      await expect(dialog(page)).toBeVisible();
      await dialog(page).locator('[data-unsaved="stay"]').click();
    };

    await test.step('Watcher policy: draft, revert, save', async () => {
      await openLeaf(page, 'watcher', 'watcher-settings');
      const input = page.locator('#watcher-max-cycles');
      await expect(input).toBeVisible();
      const saved = await input.inputValue();
      await input.fill('7');
      await leave();
      await stay();
      await expect(input).toHaveValue('7');
      await input.fill(saved);
      await leave();
      await noPrompt();
      await openLeaf(page, 'watcher', 'watcher-settings');
      await input.fill('9');
      await page.locator('#watcher-save').click();
      await expect(input).toHaveValue('9');
      await page.waitForTimeout(1000);
      await leave();
      await noPrompt();
    });

    await test.step('Watcher action inputs are not a draft', async () => {
      await openLeaf(page, 'watcher', 'watcher-actions');
      await page.locator('#watcher-claim-chat').fill('chat-123');
      await page.locator('#watcher-findings-hash').fill('abc123');
      await leave();
      await noPrompt();
    });

    await test.step('API key: typed secret asks, emptied or saved does not', async () => {
      await openLeaf(page, 'harness', 'harness-provider-keys');
      await page.locator('#settings-harness-picker').getByRole('option', { name: 'OpenRouter' }).click();
      await expectTab(page, 'harness-openrouter-keys');
      const key = page.locator('#openrouter-api-key-input input');
      const testKey = 'sk-or-v1-' + 'a'.repeat(64);
      await key.fill(testKey);
      await leave();
      await stay();
      await key.fill('');
      await leave();
      await noPrompt();
      await openLeaf(page, 'harness', 'harness-provider-keys');
      await expectTab(page, 'harness-openrouter-keys');
      await key.fill(testKey);
      await page.locator('#openrouter-api-key-save-btn').click();
      await expect(key).toHaveValue('');
      await leave();
      await noPrompt();
    });

    await test.step('failed save and an edit made while saving stay unsaved', async () => {
      await openLeaf(page, 'connection', 'connection-general');
      const input = page.locator('#lan-host-input input');
      const saved = await input.inputValue();
      await input.fill('192.0.2.50');
      await input.fill(saved);
      await leave();
      await noPrompt();

      await openLeaf(page, 'connection', 'connection-general');
      await page.route('**/api/settings', (route) => (route.request().method() === 'PATCH'
        ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"ok":false}' })
        : route.fallback()));
      await input.fill('192.0.2.51');
      await page.locator('#lan-save-btn').click();
      await page.waitForTimeout(500);
      await leave();
      await stay();
      await page.unroute('**/api/settings');

      let release;
      const held = new Promise((resolve) => { release = resolve; });
      await page.route('**/api/settings', async (route) => {
        if (route.request().method() === 'PATCH') await held;
        await route.fallback();
      });
      await page.locator('#lan-save-btn').click();
      await input.fill('192.0.2.52');
      const answered = page.waitForResponse((response) => response.url().endsWith('/api/settings') && response.request().method() === 'PATCH');
      release();
      await answered;
      await page.waitForTimeout(500);
      await leave();
      await stay();
    });
  } finally {
    await context.close();
  }
});

test('phone: the menu button moves focus to the current tree row and back', async ({ browser }) => {
  const { context, page } = await openSettings(browser, { width: 360, height: 780, tab: 'harness-codex-models' });
  try {
    const menu = page.locator('#header-menu-btn');
    await menu.click();
    await expect(node(page, 'harness-provider-models')).toBeFocused();
    await node(page, 'harness-provider-keys').click();
    await expectTab(page, 'harness-codex-keys');
    await expect(menu).toBeFocused();
    await menu.press('Enter');
    await expect(node(page, 'harness-provider-keys')).toBeFocused();
    await page.goBack();
    await expectTab(page, 'harness-codex-keys');
  } finally {
    await context.close();
  }
});

test('phone: the list keeps the draft and the next page asks before dropping it', async ({ browser }, testInfo) => {
  const { context, page } = await openSettings(browser, { width: 360, height: 780, tab: 'delegations-limits' });
  try {
    const box = page.locator('#settings-delegation-limits-root cr-checkbox[data-delegation-field="auto_verify_handoff"]');
    await expect(box).toBeVisible();
    await box.click();
    // The menu button only shows the list; the form stays mounted behind it.
    await page.locator('#header-menu-btn').click();
    await expect(node(page, 'delegations-limits')).toBeFocused();
    await expect(dialog(page)).toHaveCount(0);
    await node(page, 'delegations-review').click();
    await expect(dialog(page)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('unsaved-dialog-360.png') });
    await dialog(page).locator('[data-unsaved="discard"]').click();
    await expectTab(page, 'delegations-review');
    await expect(dialog(page)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

for (const width of [360, 1280]) {
  for (const lang of ['pl', 'en']) {
    for (const theme of ['cretli-dark', 'cretli-light']) {
      test(`visual ${width}px ${lang} ${theme}`, async ({ browser }, testInfo) => {
        const { context, page, path } = await openSettings(browser, { width, height: width < 768 ? 780 : 900, lang, theme });
        const shot = (name) => page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${lang}-${theme.slice(7)}.png`) });
        const overflow = (selector = '#settings-panel .settings-sections') => page.evaluate((scope) => {
          const wide = [...document.querySelectorAll(scope)]
            .filter((el) => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
            .map((el) => el.id || el.className);
          if (document.documentElement.scrollWidth > window.innerWidth + 1) wide.push('document');
          return wide;
        }, selector);
        try {
          expect(await ensureSidebarOpen(page)).toBe(true);
          for (const id of ['harness', 'chat', 'delegations']) await node(page, id).click();
          await shot('tree');
          // The page behind the drawer is whatever opened first; only the tree is checked here.
          expect.soft(await overflow('#sidebar-settings-body'), 'tree').toEqual([]);
          for (const [name, tab, ready] of [
            ['harness-antigravity', 'harness-antigravity-keys', '#settings-harness-context-state, .settings-harness-context-state'],
            ['harness-claude-models', 'harness-claude-models', '#claude-model-settings-list'],
            ['titles', 'chat-titles', '.settings-section[data-settings-tab="chat-titles"]'],
            ['usage-overview', 'harness-overview-roles', '#model-usage-overview-section'],
          ]) {
            await page.goto(path(tab));
            await expectTab(page, tab);
            await expect(page.locator(ready).first()).toBeVisible();
            await page.waitForTimeout(1200);
            await shot(name);
            expect.soft(await overflow(), name).toEqual([]);
          }
        } finally {
          await context.close();
        }
      });
    }
  }
}

test('settings search opens a lazy cleanup section from the diagnostics path', async ({ browser }) => {
  const { context, page } = await openSettings(browser);
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    const search = page.locator('#sidebar-settings-search input');
    const results = page.locator('#settings-search-results button');
    await search.fill('Diag');
    await expect(results.filter({ hasText: 'Wydajność' }).first()).toBeVisible();
    await search.fill('Ustawienia → Diagnostyka → Wydajność');
    await expect(results.first().locator('strong')).toHaveText('Wydajność');
    await search.fill('automatyczne sprzatanie');
    await expect(results.first().locator('strong')).toHaveText('Pliki tymczasowe');
    await search.press('Enter');
    await expectTab(page, 'diagnostics-performance');
    await expect(page.locator('cr-temp-files-settings.settings-search-highlight')).toBeInViewport();
  } finally {
    await context.close();
  }
});

test('settings search highlights translated controls and remembers only selected results', async ({ browser }) => {
  const { context, page } = await openSettings(browser);
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    const search = page.locator('#sidebar-settings-search input');
    const rows = page.locator('#settings-search-results button');
    await search.fill('oczekujacych akcji');
    await expect(rows.first().locator('mark').first()).toHaveText('oczekujących');
    await search.press('Enter');
    await expectTab(page, 'chat-widgets');
    await expect(page.locator('#chat-widget-pending-bar.settings-search-highlight')).toBeInViewport();
    await search.fill('');
    await expect(rows).toHaveCount(1);
    await page.getByRole('button', { name: 'Wyczyść historię', exact: true }).click();
    await expect(rows).toHaveCount(0);
    await search.fill('a');
    await expect(rows).toHaveCount(30);
    await page.locator('.settings-search-more').click();
    await expect(rows).toHaveCount(60);
    await search.press('Escape');
    await expect(page.locator('#sidebar-settings-tree')).toBeVisible();
  } finally { await context.close(); }
});

test('settings search on a narrow phone accepts typos and opens the selected field', async ({ browser }) => {
  const { context, page } = await openSettings(browser, { width: 360, height: 780, tab: 'workspace' });
  try {
    await page.locator('#header-menu-btn').click();
    const search = page.locator('#sidebar-settings-search input');
    const first = page.locator('#settings-search-results button').first();
    await search.fill('wydajnsc');
    await expect(first.locator('strong')).toHaveText('Wydajność');
    await search.fill('rozmiar czcionki');
    await expect(first.locator('mark').first()).toHaveText('Rozmiar');
    expect(await first.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await first.click();
    await expectTab(page, 'interface-terminal');
    await expect(page.locator('[data-i18n="settings.fontSize"].settings-search-highlight')).toBeInViewport();
  } finally { await context.close(); }
});

test('settings search locates deferred delegation controls without toggling them', async ({ browser }) => {
  const { context, page } = await openSettings(browser);
  try {
    expect(await ensureSidebarOpen(page)).toBe(true);
    const search = page.locator('#sidebar-settings-search input');
    await search.fill('zwrot nieudanego verify');
    await search.press('ArrowDown');
    await expect(page.locator('#settings-search-results button').first()).toBeFocused();
    await page.keyboard.press('Enter');
    await expectTab(page, 'delegations-limits');
    await expect(page.locator('[data-delegation-field="auto_verify_handoff"].settings-search-highlight')).toBeInViewport();
  } finally { await context.close(); }
});

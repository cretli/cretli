import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { ensureAuthenticatedPage, ensureSidebarOpen } from './chat-e2e-helpers.js';
import { cretliCsrfHeaders } from './spa-route-helpers.js';

async function openConfiguredSidebar(page) {
  await ensureAuthenticatedPage(page);
  const response = await page.request.patch('/api/settings', {
    headers: await cretliCsrfHeaders(page.request),
    data: { firstRunSetupDismissed: true, workspaceAddPath: process.cwd(), workspaceAddAs: 'folder' },
  });
  expect(response.ok()).toBeTruthy();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await ensureSidebarOpen(page);
}

// Exercise the production components in a browser without provider calls or real workspace data.
const harness = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      import './app_front/components/ui/cr-segmented-control.js';
      import './app_front/components/ui/cr-tabs.js';
      import './app_front/components/ui/cr-swipe-picker.js';
      import './app_front/components/ui/cr-todo-card.js';
      import './app_front/features/initiatives/cr-initiatives-panel.js';
      import { preloadMarkdown } from './app_front/lib/render-markdown.js';
      import { renderChatContextCacheChartHtml, bindChatContextCacheChart } from './app_front/features/chat/chatContextCacheChartView.js';
      import './app_front/features/settings/watcher/components/watcherRegions.js';
      import { ws } from './app_front/features/settings/watcher/store.js';
      import { bindWatcherDashboard } from './app_front/features/settings/watcher/bindings.js';
      window.segmentHarness = { renderChatContextCacheChartHtml, bindChatContextCacheChart, ws, bindWatcherDashboard, preloadMarkdown };
    `,
  },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;

test.use({ serviceWorkers: 'block' });

async function openHarness(page) {
  await page.route('**/__segmented-control-test', (route) => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><body><main id="fixture"></main><script src="/__segmented-control-test.js"></script></body></html>',
  }));
  await page.route('**/__segmented-control-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.addInitScript(() => {
    localStorage.setItem('cretli-haptics', '1');
    window.ticks = [];
    Object.defineProperty(navigator, 'vibrate', { value: (pattern) => { window.ticks.push(pattern); return true; }, configurable: true });
  });
  await page.goto('/__segmented-control-test');
  await page.waitForFunction(() => window.segmentHarness);
  await page.evaluate(async () => {
    const control = document.createElement('cr-segmented-control');
    control.id = 'example';
    control.style.width = '420px';
    control.style.setProperty('--cr-space-2', '8px');
    control.style.setProperty('--cr-segment-height', '30px');
    control.setAttribute('aria-label', 'Example');
    for (const [value, label] of [['a', 'A'], ['b', 'A much longer option'], ['c', 'C']]) {
      const button = document.createElement('button');
      button.type = 'button'; button.value = value; button.textContent = label;
      control.append(button);
    }
    window.changes = [];
    control.addEventListener('cr-segmented-change', (event) => window.changes.push(event.detail.value));
    document.getElementById('fixture').append(control);
    await control.updateComplete;
  });
  await expect(page.locator('#example .strip')).toHaveClass(/ready/);
}

async function expectThumbAligned(control) {
  await expect.poll(() => control.evaluate((element) => {
    const active = element.querySelector('button[aria-pressed="true"], button[aria-selected="true"]').getBoundingClientRect();
    const thumb = element.shadowRoot.querySelector('.thumb').getBoundingClientRect();
    return Math.abs(active.left - thumb.left) + Math.abs(active.width - thumb.width);
  })).toBeLessThan(1);
}

test('segmented tabs share dragging, haptics, workspace memory and live count badges', async ({ page }) => {
  await openHarness(page);
  await page.evaluate(async () => {
    const tabs = document.createElement('cr-tabs');
    tabs.id = 'segmented-tabs';
    tabs.variant = 'segmented';
    tabs.storageKey = 'segmented-tabs-test';
    tabs.workspaceKey = 'acme';
    localStorage.setItem('segmented-tabs-test:other', 'list');
    tabs.style.cssText = 'width:360px;--cr-control-height:28px;--cr-space-1:4px;--cr-space-2:8px';
    tabs.innerHTML = '<button type="button" role="tab" data-tab="list" aria-selected="true">List</button><button type="button" role="tab" data-tab="blocked">Blocked</button><button type="button" role="tab" data-tab="later" hidden>Later</button>';
    window.tabChanges = [];
    tabs.addEventListener('cr-tabs-change', (event) => window.tabChanges.push(event.detail.value));
    document.getElementById('fixture').append(tabs);
    await tabs.updateComplete;
    tabs.setCount('blocked', 12, 'Blocked');
    tabs.setCount('later', 123, 'Later');
  });
  const tabs = page.locator('#segmented-tabs');
  const control = tabs.locator('cr-segmented-control');
  const blocked = tabs.getByRole('tab', { name: 'Blocked: 12', exact: true });
  await expect(blocked.locator('.cr-tab-count')).toHaveText('12');
  await expect(tabs.getByRole('tab', { name: 'Later: 123', exact: true })).toBeVisible();
  await blocked.click();
  await expect(blocked).toHaveAttribute('aria-selected', 'true');
  await expect(blocked).not.toHaveAttribute('aria-pressed');
  expect(await page.evaluate(() => window.ticks.length)).toBe(1);
  await expectThumbAligned(control);
  await blocked.press('ArrowRight');
  await expect(tabs.getByRole('tab', { name: 'Later: 123', exact: true })).toHaveAttribute('aria-selected', 'true');
  await tabs.evaluate(async (element) => { element.workspaceKey = 'other'; await element.updateComplete; });
  await expect(tabs.getByRole('tab', { name: 'List', exact: true })).toHaveAttribute('aria-selected', 'true');
  await tabs.evaluate(async (element) => { element.workspaceKey = 'acme'; await element.updateComplete; });
  await expect(tabs.getByRole('tab', { name: 'Later: 123', exact: true })).toHaveAttribute('aria-selected', 'true');
  const start = await tabs.getByRole('tab', { name: 'Later: 123', exact: true }).boundingBox();
  const end = await tabs.getByRole('tab', { name: 'List', exact: true }).boundingBox();
  await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2);
  await page.mouse.down();
  await page.mouse.move(end.x + end.width / 2, end.y + end.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(tabs.getByRole('tab', { name: 'List', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expectThumbAligned(control);
  await tabs.evaluate((element) => element.setCount('blocked', 0, 'Blocked'));
  await expect(tabs.locator('[data-tab="blocked"]')).toBeHidden();
  await tabs.evaluate((element) => element.setCount('blocked', 7, 'Blocked'));
  await expect(tabs.getByRole('tab', { name: 'Blocked: 7', exact: true }).locator('.cr-tab-count')).toHaveText('7');
  expect(await page.evaluate(() => window.tabChanges)).toEqual(['blocked', 'later', 'list', 'later', 'list']);
});

async function dragScrollableBackground(page, control, touch, direction, cancel = false) {
  const active = await control.locator('[aria-selected="true"]').boundingBox();
  const strip = control.locator('.strip');
  const viewport = await strip.boundingBox();
  const start = { x: active.x + active.width / 2, y: active.y + active.height / 2 };
  const end = direction > 0 ? viewport.x + viewport.width - 5 : viewport.x + 5;
  const session = touch ? await page.context().newCDPSession(page) : null;
  try {
    if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
    else { await page.mouse.move(start.x, start.y); await page.mouse.down(); }
    for (let step = 1; step <= 10; step++) {
      const point = { x: start.x + (end - start.x) * step / 10, y: start.y };
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, id: 1 }] });
      else await page.mouse.move(point.x, point.y);
    }
    await expect(strip).toHaveClass(/dragging/);
    await expect.poll(() => strip.evaluate((element, dir) => dir > 0
      ? element.scrollWidth - element.clientWidth - element.scrollLeft : element.scrollLeft, direction)).toBeLessThan(2);
    expect(await page.evaluate(() => window.scrollSelectionChanges)).toEqual([]);
    if (session) await session.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
    else {
      if (cancel) await strip.evaluate((element) => element.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true })));
      await page.mouse.up();
    }
  } finally { await session?.detach(); }
}

for (const touch of [false, true]) test.describe(`scrollable tabs with ${touch ? 'touch' : 'mouse'}`, () => {
  test.use({ hasTouch: touch, isMobile: touch, viewport: { width: 390, height: 844 } });

  test('full labels and badges scroll without changing selection and reveal the selected tab', async ({ page }, testInfo) => {
    await openHarness(page);
    await page.addStyleTag({ url: '/dist/app/index.css' });
    await page.evaluate(async () => {
      const tabs = document.createElement('cr-tabs');
      tabs.id = 'scrollable-tabs';
      tabs.variant = 'segmented';
      tabs.scrollable = true;
      tabs.style.width = '260px';
      tabs.innerHTML = ['Lista', 'Zablokowane', 'Na później', 'Zgłoszenia', 'Strażnik'].map((label, index) =>
        `<button type="button" role="tab" data-tab="${index}">${label}</button>`).join('');
      document.getElementById('fixture').append(tabs);
      await tabs.updateComplete;
      tabs.setCount('1', 78, 'Zablokowane');
      tabs.setCount('2', 182, 'Na później');
      tabs.setCount('3', 69, 'Zgłoszenia');
      window.scrollSelectionChanges = [];
      tabs.addEventListener('cr-tabs-change', (event) => window.scrollSelectionChanges.push(event.detail.value));
    });
    const tabs = page.locator('#scrollable-tabs');
    const control = tabs.locator('cr-segmented-control');
    const strip = control.locator('.strip');
    const first = tabs.locator('[data-tab="0"]');
    const last = tabs.locator('[data-tab="4"]');
    await expect(control).toHaveAttribute('scrollable', '');
    expect(await strip.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeGreaterThan(50);
    await expect(control.locator('.scrollbar')).toHaveCount(0);
    expect(await strip.evaluate((element) => getComputedStyle(element).scrollbarWidth)).toBe('none');
    for (const label of await tabs.locator('.cr-tab-label').all()) {
      expect(await label.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    }
    const rect = await strip.boundingBox();
    const start = { x: rect.x + rect.width * 0.8, y: rect.y + 10 };
    const end = { x: rect.x + rect.width * 0.2, y: start.y };
    const session = touch ? await page.context().newCDPSession(page) : null;
    try {
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
      else { await page.mouse.move(start.x, start.y); await page.mouse.down(); }
      for (let step = 1; step <= 10; step++) {
        const point = { x: start.x + (end.x - start.x) * step / 10, y: start.y };
        if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, id: 1 }] });
        else await page.mouse.move(point.x, point.y);
      }
      if (session) await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      else await page.mouse.up();
    } finally { await session?.detach(); }
    await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(40);
    await expect(first).toHaveAttribute('aria-selected', 'true');
    expect(await page.evaluate(() => window.ticks)).toEqual([]);
    await expectThumbAligned(control);
    await last.focus();
    await last.press('End');
    await expect(last).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => strip.evaluate((element) => {
      const active = element.getRootNode().host.querySelector('[aria-selected="true"]').getBoundingClientRect();
      const viewport = element.getBoundingClientRect();
      return active.left >= viewport.left && active.right <= viewport.right;
    })).toBe(true);
    await expectThumbAligned(control);
    await tabs.screenshot({ path: testInfo.outputPath('todo-tabs-scrolled.png') });
    await last.press('Home');
    await expect(first).toHaveAttribute('aria-selected', 'true');
    await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeLessThan(3);
    await expectThumbAligned(control);
    if (!touch) {
      await strip.hover();
      await page.mouse.wheel(0, 100);
      await expect.poll(() => strip.evaluate((element) => element.scrollLeft)).toBeGreaterThan(40);
      await expect(first).toHaveAttribute('aria-selected', 'true');
    }
    await strip.evaluate((element) => { element.scrollLeft = 0; });
    await page.evaluate(() => { window.scrollSelectionChanges = []; window.ticks = []; });
    await dragScrollableBackground(page, control, touch, 1);
    await expect(last).toHaveAttribute('aria-selected', 'true');
    await expectThumbAligned(control);
    expect(await page.evaluate(() => window.scrollSelectionChanges)).toEqual(['4']);
    expect(await page.evaluate(() => window.ticks.length)).toBeGreaterThan(0);
    await page.evaluate(() => { window.scrollSelectionChanges = []; });
    await dragScrollableBackground(page, control, touch, -1, true);
    await expect(last).toHaveAttribute('aria-selected', 'true');
    await expectThumbAligned(control);
    await expect.poll(() => strip.evaluate((element) => element.scrollWidth - element.clientWidth - element.scrollLeft)).toBeLessThan(2);
    expect(await page.evaluate(() => window.scrollSelectionChanges)).toEqual([]);
    await tabs.screenshot({ path: testInfo.outputPath('todo-tabs-full-labels.png') });
  });
});

test('swipe picker emits a change for the last picked value after the host reset it', async ({ page }) => {
  await openHarness(page);
  const changes = await page.evaluate(async () => {
    const picker = document.createElement('cr-swipe-picker');
    picker.items = [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }, { value: 'c', label: 'C' }];
    picker.value = 'a';
    const seen = [];
    picker.addEventListener('cr-change', (event) => seen.push(event.detail.value));
    document.getElementById('fixture').append(picker);
    await picker.updateComplete;
    const chip = (label) => [...picker.shadowRoot.querySelectorAll('.chip')].find((el) => el.textContent.includes(label));
    chip('B').click();
    // A reopened modal sets the value back without an event; picking B again must still emit.
    picker.value = 'a';
    await picker.updateComplete;
    chip('B').click();
    // A keyboard step settles later; flush() delivers it at once.
    picker.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight' }));
    picker.flush();
    return seen;
  });
  expect(changes).toEqual(['b', 'b', 'c']);
});

test('workspace icon rolls both cells together, queues reversals and respects reduced motion', async ({ page }) => {
  await openHarness(page);
  const rolling = await page.evaluate(async () => {
    const picker = document.createElement('cr-swipe-picker');
    picker.id = 'workspace-roller';
    picker.iconOnly = true;
    picker.style.setProperty('--cr-control-height', '32px');
    let index = 0;
    const icons = ['🚀', '📁'];
    const paint = () => {
      picker.value = String(index);
      picker.items = [{ value: String(index), label: `Workspace ${index}` }];
      const icon = document.createElement('span');
      icon.textContent = icons[index];
      icon.style.cssText = 'display:inline-flex;width:22px;height:22px;font:20px sans-serif;align-items:center;justify-content:center';
      picker.replaceChildren(icon);
    };
    picker.addEventListener('cr-vstep', (event) => {
      const next = index + event.detail.dir;
      if (next < 0 || next >= icons.length) return;
      index = next;
      event.detail.handled = true;
      paint();
    });
    paint();
    document.getElementById('fixture').append(picker);
    await picker.updateComplete;
    const key = async (key) => {
      picker.shadowRoot.querySelector('button').dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, composed: true }));
      await picker.updateComplete;
    };
    await key('ArrowUp');
    const animation = picker._iconAnimation;
    animation.pause();
    animation.currentTime = 60;
    const viewport = picker.shadowRoot.querySelector('.icon-window').getBoundingClientRect();
    const before = picker.shadowRoot.querySelector('.icon-before').getBoundingClientRect();
    const after = picker.shadowRoot.querySelector('.icon-after').getBoundingClientRect();
    const state = {
      icons: [picker.shadowRoot.querySelector('.icon-before').textContent, picker.shadowRoot.querySelector('.icon-after').textContent],
      outgoingAbove: before.top < viewport.top,
      incomingBelow: after.top > viewport.top,
      spacing: after.top - before.top,
      height: viewport.height,
      fades: animation.effect.getKeyframes().some((frame) => 'opacity' in frame),
    };
    await key('ArrowDown');
    state.queuedWithoutRestart = picker._iconAnimation === animation && animation.currentTime === 60;
    animation.finish();
    await animation.finished;
    const reverse = picker._iconAnimation;
    reverse.pause();
    reverse.currentTime = 60;
    state.reverseIcons = [picker.shadowRoot.querySelector('.icon-before').textContent, picker.shadowRoot.querySelector('.icon-after').textContent];
    state.reverseMovesDown = picker.shadowRoot.querySelector('.icon-before').getBoundingClientRect().top > viewport.top;
    reverse.finish();
    await reverse.finished;
    return state;
  });
  expect(rolling.icons).toEqual(['🚀', '📁']);
  expect(rolling.outgoingAbove).toBe(true);
  expect(rolling.incomingBelow).toBe(true);
  expect(rolling.spacing).toBeCloseTo(rolling.height, 1);
  expect(rolling.fades).toBe(false);
  expect(rolling.queuedWithoutRestart).toBe(true);
  expect(rolling.reverseIcons).toEqual(['📁', '🚀']);
  expect(rolling.reverseMovesDown).toBe(true);
  const picker = page.locator('#workspace-roller');
  await expect(picker.locator('.icon-track')).toBeHidden();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await picker.getByRole('button').press('ArrowUp');
  await expect(picker.getByRole('button')).toHaveAttribute('aria-label', 'Workspace 1');
  expect(await picker.evaluate((element) => element._iconAnimation)).toBeNull();
  await expect(picker.locator('.icon-track')).toBeHidden();
});

test('segmented control: click, keyboard, disabled options, resize and silent external state', async ({ page }) => {
  await openHarness(page);
  const control = page.locator('#example');
  const option = (value) => control.locator(`button[value="${value}"]`);
  await expectThumbAligned(control);
  expect(await control.locator('.thumb').evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0.2s, 0.2s');
  await option('b').click();
  await expect(option('b')).toHaveAttribute('aria-pressed', 'true');
  await expectThumbAligned(control);
  expect(await page.evaluate(() => ({ changes: window.changes, ticks: window.ticks }))).toEqual({ changes: ['b'], ticks: [8] });
  await option('b').click();
  expect(await page.evaluate(() => window.changes)).toEqual(['b']);
  await option('b').press('End');
  await expect(option('c')).toBeFocused();
  await option('c').press('Home');
  await expect(option('a')).toBeFocused();
  await option('b').evaluate((button) => { button.disabled = true; });
  await option('a').press('ArrowRight');
  await expect(option('c')).toBeFocused();
  await expect(option('b')).toHaveAttribute('tabindex', '-1');
  await expect(control.locator('button[tabindex="0"]')).toHaveCount(1);
  const before = await page.evaluate(() => [window.changes.length, window.ticks.length]);
  await control.evaluate((element) => { element.value = 'a'; element.hidden = true; });
  await control.evaluate((element) => {
    element.style.width = '300px'; element.querySelector('button[value="a"]').textContent = 'Relabelled'; element.hidden = false;
  });
  await expectThumbAligned(control);
  expect(await page.evaluate(() => [window.changes.length, window.ticks.length])).toEqual(before);
  await page.evaluate(() => localStorage.setItem('cretli-haptics', '0'));
  await option('c').click();
  expect(await page.evaluate(() => window.ticks.length)).toBe(before[1]);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.evaluate(() => localStorage.setItem('cretli-haptics', '1'));
  await option('a').click();
  expect(await page.evaluate(() => window.ticks.length)).toBe(before[1]);
  expect(await control.locator('.thumb').evaluate((el) => getComputedStyle(el).transitionDuration)).toBe('0s');
});

test('segmented control: pointer drag commits once, cancellation restores selection', async ({ page }) => {
  await openHarness(page);
  const control = page.locator('#example');
  const a = await control.locator('button[value="a"]').boundingBox();
  const c = await control.locator('button[value="c"]').boundingBox();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
  await page.mouse.down();
  await page.mouse.move(c.x + c.width / 2, c.y + c.height / 2, { steps: 15 });
  await page.mouse.up();
  await expect(control).toHaveAttribute('value', 'c');
  await expectThumbAligned(control);
  expect(await page.evaluate(() => window.changes)).toEqual(['c']);
  expect(await page.evaluate(() => window.ticks)).toEqual([8, 8]);
  await page.mouse.down();
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2, { steps: 15 });
  await control.locator('.strip').evaluate((strip) => strip.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 1, bubbles: true })));
  await page.mouse.up();
  await expect(control).toHaveAttribute('value', 'c');
  await expectThumbAligned(control);
  expect(await page.evaluate(() => window.changes)).toEqual(['c']);
  await control.locator('button[value="b"]').click();
  await expect(control).toHaveAttribute('value', 'b');
  expect(await page.evaluate(() => window.changes)).toEqual(['c', 'b']);
  const b = await control.locator('button[value="b"]').boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(c.x + c.width / 2 + 80, c.y + c.height / 2, { steps: 10 });
  const edges = await control.evaluate((el) => ({
    thumb: el.shadowRoot.querySelector('.thumb').getBoundingClientRect().right,
    strip: el.shadowRoot.querySelector('.strip').getBoundingClientRect().right,
  }));
  expect(edges.thumb).toBeLessThan(edges.strip);
  await page.mouse.up();
  await expect(control).toHaveAttribute('value', 'c');
  await expectThumbAligned(control);
});

test('chart and live watcher preserve the control and keyboard focus during updates', async ({ page }) => {
  await openHarness(page);
  await page.evaluate(async () => {
    const { renderChatContextCacheChartHtml, bindChatContextCacheChart, ws, bindWatcherDashboard } = window.segmentHarness;
    const chart = document.createElement('section'); chart.id = 'chart';
    const series = { breaks: [], compactions: [], points: Array.from({ length: 120 }, (_, i) => ({
      observedAt: new Date(1700000000000 + i * 1000).toISOString(), totalTokens: 1000 + i, cacheReadTokens: 500,
      categories: { messages: 1000 + i },
    })) };
    chart.innerHTML = renderChatContextCacheChartHtml(series, (key) => key);
    document.getElementById('fixture').append(chart);
    bindChatContextCacheChart(chart, series, (key) => key);
    window.chartControl = chart.querySelector('[data-chart-range]');
    const watcher = document.createElement('cr-watcher-dashboard'); watcher.id = 'watcher-dashboard';
    ws.lastView = { watcher: {} }; ws.lastStats = {}; ws.dash = { range: '24h', selectedCycleId: '', decisionsFilter: 'all' };
    document.getElementById('fixture').append(watcher);
    await watcher.updateComplete;
    bindWatcherDashboard(document.getElementById('fixture'));
    window.watcherControl = watcher.querySelector('cr-segmented-control');
  });
  const range = page.locator('#chart [data-chart-range]');
  await range.locator('[value="30"]').click();
  await expect(range).toHaveAttribute('value', '30');
  expect(await page.evaluate(() => window.chartControl === document.querySelector('#chart [data-chart-range]'))).toBe(true);
  await expect(range.locator('[value="30"]')).toBeFocused();
  await range.locator('[value="30"]').press('ArrowLeft');
  await expect(range).toHaveAttribute('value', '100');
  const mode = page.locator('#chart [data-chart-mode]');
  await mode.locator('[value="composition"]').click();
  await expect(page.locator('#chart .chat-context-layer')).not.toHaveCount(0);
  const watcher = page.locator('#watcher-dashboard cr-segmented-control');
  await watcher.locator('[value="1h"]').click();
  await expect(watcher).toHaveAttribute('value', '1h');
  expect(await page.evaluate(() => window.segmentHarness.ws.dash.range)).toBe('1h');
  await page.evaluate(() => { window.segmentHarness.ws.lastStats = { cycles: { recent: [] } }; });
  await expect(watcher.locator('[value="1h"]')).toBeFocused();
  expect(await page.evaluate(() => window.watcherControl === document.querySelector('#watcher-dashboard cr-segmented-control'))).toBe(true);
  await expectThumbAligned(watcher);
});

test('plans and Todo notes reuse the control while preserving their content and focus', async ({ page }) => {
  await openHarness(page);
  await page.evaluate(async () => {
    await window.segmentHarness.preloadMarkdown();
    const plans = document.createElement('cr-initiatives-panel');
    plans.id = 'plans';
    const todo = document.createElement('cr-todo-card');
    todo.id = 'todo'; todo.item = { id: 'example', title: 'Example', status: 'idea', body: '**Saved draft**' }; todo.activeTab = 'notes';
    document.getElementById('fixture').append(plans, todo);
    await Promise.all([plans.updateComplete, todo.updateComplete]);
    window.plansControl = plans.shadowRoot.querySelector('cr-segmented-control');
    window.todoControl = todo.querySelector('cr-segmented-control');
  });
  const plans = page.locator('#plans .view-switch');
  await plans.locator('[value="map"]').click();
  await expect(page.locator('#plans [role="search"]')).toBeVisible();
  await plans.locator('[value="map"]').press('ArrowLeft');
  await expect(plans).toHaveAttribute('value', 'list');
  await expect(plans.locator('[value="list"]')).toBeFocused();
  const todo = page.locator('#todo .todo-item-body-tabs');
  await todo.locator('[value="preview"]').click();
  await expect(page.locator('#todo .todo-item-body-preview strong')).toHaveText('Saved draft');
  await todo.locator('[value="preview"]').press('Home');
  await expect(todo).toHaveAttribute('value', 'edit');
  await expect(page.locator('#todo .todo-item-body-edit textarea')).toHaveValue('**Saved draft**');
  expect(await page.evaluate(() => window.plansControl === document.querySelector('#plans').shadowRoot.querySelector('cr-segmented-control'))).toBe(true);
  expect(await page.evaluate(() => window.todoControl === document.querySelector('#todo cr-segmented-control'))).toBe(true);
});

test('both sidebar switches use the same sliding control and persist their selection', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('cretli-sidebar-content', 'chats');
    localStorage.setItem('cretli-lang', 'pl');
    localStorage.setItem('cretli-haptics', '1');
    window.ticks = [];
    Object.defineProperty(navigator, 'vibrate', { value: (pattern) => { window.ticks.push(pattern); return true; } });
  });
  await openConfiguredSidebar(page);
  const content = page.locator('cr-segmented-control#sidebar-content-modes');
  const views = page.locator('cr-segmented-control#sidebar-view-modes');
  await expect(content).toBeVisible();
  await expect(views).toBeVisible();
  await views.locator('[value="all"]').click();
  await expect(views).toHaveAttribute('value', 'all');
  await expectThumbAligned(views);
  await content.locator('[value="docs"]').click();
  await expect(views).toBeHidden();
  await expectThumbAligned(content);
  await content.locator('[value="docs"]').press('Home');
  await expect(views).toBeVisible();
  await expect(views).toHaveAttribute('value', 'all');
  await expectThumbAligned(views);
  await content.locator('[value="chats"]').press('End');
  await expect(content).toHaveAttribute('value', 'settings');
  await expect(page.locator('#settings-panel')).toHaveClass(/active/);
  await expectThumbAligned(content);
  await content.locator('[value="settings"]').press('Home');
  await expect(content).toHaveAttribute('value', 'chats');
  await expect(views).toBeVisible();
  expect((await page.evaluate(() => window.ticks)).length).toBeGreaterThanOrEqual(3);
  await page.reload();
  await ensureSidebarOpen(page);
  await expect(content).toHaveAttribute('value', 'chats');
  await expect(views).toHaveAttribute('value', 'all');
});

async function touchDrag(page, from, to, beforeRelease, cancel = false) {
  const first = await from.boundingBox();
  const last = await to.boundingBox();
  const start = { x: first.x + first.width / 2, y: first.y + first.height / 2 };
  const end = { x: last.x + last.width / 2, y: last.y + last.height / 2 };
  const touch = await page.context().newCDPSession(page);
  try {
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ ...start, id: 1 }] });
    for (let step = 1; step <= 10; step++) {
      await touch.send('Input.dispatchTouchEvent', {
        type: 'touchMove', touchPoints: [{ x: start.x + (end.x - start.x) * step / 10, y: start.y, id: 1 }],
      });
    }
    await beforeRelease?.();
    await touch.send('Input.dispatchTouchEvent', { type: cancel ? 'touchCancel' : 'touchEnd', touchPoints: [] });
  } finally {
    await touch.detach();
  }
}

test.describe('touch dragging', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('touch capture keeps the highlight dragging until release and cancellation restores it', async ({ page }) => {
    await openHarness(page);
    const control = page.locator('#example');
    await control.evaluate((element) => { element.style.width = '300px'; });
    await expectThumbAligned(control);
    const from = control.locator('button[value="a"]');
    const to = control.locator('button[value="c"]');
    const first = await from.boundingBox();
    await touchDrag(page, from, to, async () => {
      await expect(control.locator('.strip')).toHaveClass(/dragging/);
      const thumb = await control.locator('.thumb').boundingBox();
      expect(thumb.x).toBeGreaterThan(first.x + 30);
    });
    await expect(control).toHaveAttribute('value', 'c');
    await expectThumbAligned(control);
    expect(await page.evaluate(() => window.changes)).toEqual(['c']);
    expect(await page.evaluate(() => window.ticks)).toEqual([8, 8]);
    await touchDrag(page, to, from, async () => {
      await expect(control.locator('.strip')).toHaveClass(/dragging/);
    }, true);
    await expect(control).toHaveAttribute('value', 'c');
    await expectThumbAligned(control);
    expect(await page.evaluate(() => window.changes)).toEqual(['c']);
  });

  test('dragging either sidebar switch in both directions leaves the drawer open', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('cretli-sidebar-content', 'chats'));
    await openConfiguredSidebar(page);
    const content = page.locator('#sidebar-content-modes');
    const views = page.locator('#sidebar-view-modes');
    for (const [from, to] of [['chats', 'docs'], ['docs', 'chats'], ['chats', 'settings'], ['settings', 'chats']]) {
      await touchDrag(page, content.locator(`[value="${from}"]`), content.locator(`[value="${to}"]`));
      await expect(content).toHaveAttribute('value', to);
      await expectThumbAligned(content);
      await expect(page.locator('#app-sidebar')).toBeVisible();
      await expect(page.locator('body')).not.toHaveClass(/sidebar-swiping|sidebar-swipe-settling/);
    }
    await views.locator('[value="workspaces"]').click();
    for (const [from, to] of [['workspaces', 'agents'], ['agents', 'workspaces']]) {
      await touchDrag(page, views.locator(`[value="${from}"]`), views.locator(`[value="${to}"]`));
      await expect(views).toHaveAttribute('value', to);
      await expectThumbAligned(views);
      await expect(page.locator('#app-sidebar')).toBeVisible();
      await expect(page.locator('body')).not.toHaveClass(/sidebar-swiping|sidebar-swipe-settling/);
    }
  });
});

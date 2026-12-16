import { execFileSync } from 'node:child_process';
import { test, expect } from '@playwright/test';
import { ensureAuthenticatedPage } from './chat-e2e-helpers.js';

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

test('Android card on iPhone viewport: observe, busy takeover, touch, hide, expiry and scope', async ({ page }) => {
  await ensureAuthenticatedPage(page);
  const calls = [];
  let busy = true, expired = false;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u8AAAAASUVORK5CYII=', 'base64');
  await page.route('**/api/devices/android/**', route => {
    const request = route.request(), url = new URL(request.url());
    const body = request.postDataJSON() || {};
    calls.push({ path: url.pathname, chat: url.searchParams.get('chatId'), body });
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (url.pathname.endsWith('/live/start')) {
      if (body.mode !== 'observe' && busy) return json({ error: 'device-busy' }, 409);
      return json({ id: `session-${calls.length}` });
    }
    if (url.pathname.endsWith('/live/frame')) return expired ? json({ error: 'session-expired' }, 410) : route.fulfill({ contentType: 'image/png', body: png, headers: { 'X-Android-Width': '100', 'X-Android-Height': '200' } });
    if (url.pathname.endsWith('/screenshot')) return route.fulfill({ contentType: 'image/png', body: png });
    return json({ ok: true });
  });
  const widgetItem = JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import './tests/helpers/isolated-data-dir.js';
    import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
    import { WIDGET_MCP_TOOLS } from './lib/mcp/builtin/widget-tools.js';
    import { setBuiltinMcpRuntimeDeps } from './lib/mcp/builtin/runtime-deps.js';
    import { createChatWidgetStore } from './lib/chat-widgets/store.js';
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-widget-e2e-'));
    try {
      const store = createChatWidgetStore({ dataDir });
      setBuiltinMcpRuntimeDeps({ dataDir, chatWidgetStore: store });
      await WIDGET_MCP_TOOLS.find(t => t.name === 'widget_show').handler({ type: 'android', props: { serial: 'emulator-5554' } }, { session: { chatId: 'project-a', workspaceFolder: dataDir } });
      const item = store.list('project-a')[0];
      fs.rmSync(dataDir, { recursive: true, force: true });
      process.stdout.write(JSON.stringify(item), () => process.exit(0));
    } finally { fs.rmSync(dataDir, { recursive: true, force: true }); }
  `], { encoding: 'utf8', timeout: 30000 }));
  await page.route('**/api/chat-widgets/' + widgetItem.id + '?*', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ item: widgetItem }) }));
  await page.evaluate(async item => {
    await customElements.whenDefined('cr-chat-widget');
    const host = document.createElement('cr-chat-widget');
    host.widgetId = item.id; host.chatId = item.chatId; host.id = 'android-card-fixture';
    Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: '100000', background: 'var(--cr-bg)', overflow: 'auto' });
    document.body.append(host);
  }, widgetItem);
  const host = page.locator('#android-card-fixture');
  const card = host.locator('cr-android-widget');
  await card.locator('[data-android-card-refresh]').click();
  await expect(card.locator('img')).toBeVisible();
  await card.locator('[data-android-card-live]').click();
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/frame')).length).toBeGreaterThan(0);
  expect(calls.find(c => c.path.endsWith('/live/start')).body.mode).toBe('observe');
  expect(calls.some(c => c.path.endsWith('/live/input'))).toBe(false);
  await card.locator('[data-android-card-control]').click();
  await expect(card.getByRole('alert')).toContainText('device-busy');
  busy = false;
  await card.locator('[data-android-card-control]').click();
  await expect(card.locator('.viewport')).toHaveClass(/control/);
  await card.locator('img').tap();
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/input')).length).toBe(1);
  await card.locator('[data-android-card-fullscreen]').click();
  await expect.poll(() => card.evaluate(el => el.matches(':fullscreen'))).toBe(true);
  await card.locator('[data-android-card-exit-fullscreen]').click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBe(null);
  await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false }));
  await card.locator('[data-android-card-fullscreen]').click();
  await expect(card.locator('cr-dialog[open] img')).toBeVisible();
  await expect(card.locator('cr-dialog[open] [data-android-card-navigation]')).toBeVisible();
  await card.locator('cr-dialog[open] [data-android-card-navigation] cr-bar-button').first().click();
  await card.locator('cr-dialog[open] cr-bar-input input').fill('hello');
  await card.locator('cr-dialog[open] cr-bar-input input').press('Enter');
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/input')).length).toBe(3);
  await page.keyboard.press('Escape');
  await expect(card.locator('cr-dialog[open]')).toHaveCount(0);
  await card.evaluate(el => { el.hidden = true; });
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(false);
  expect(calls.some(c => c.path.endsWith('/live/stop'))).toBe(true);
  await card.evaluate(el => { el.hidden = false; el.chatId = 'project-b'; });
  expired = true;
  await card.locator('[data-android-card-live]').click();
  await expect(card.getByRole('alert')).toContainText('session-expired');
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(false);
  widgetItem.state = 'expired';
  await host.evaluate(el => el.load({ force: true }));
  await expect(card.locator('[data-android-card-control]')).toHaveAttribute('disabled', '');
  expect(calls.filter(c => c.path.endsWith('/live/input')).every(c => c.chat === 'project-a')).toBe(true);
  expect(calls.some(c => c.path.endsWith('/live/start') && c.chat === 'project-b')).toBe(true);
  expired = false;
  widgetItem.state = 'live';
  await host.evaluate(el => el.load({ force: true }));
  await card.locator('[data-android-card-live]').click();
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(true);
  widgetItem.state = 'expired';
  await host.evaluate(el => el.load({ force: true }));
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(false);
  widgetItem.state = 'live';
  await host.evaluate(el => el.load({ force: true }));
  await card.locator('[data-android-card-live]').click();
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(true);
  const stops = calls.filter(c => c.path.endsWith('/live/stop')).length;
  await host.evaluate(el => el.remove());
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/stop')).length).toBeGreaterThan(stops);


});

test('Android pool presents module, owner, queue, deadlines, pin and diagnostics on mobile', async ({ page }) => {
  const { ensureScopedRouteContext, buildScopedPanelPath } = await import('./spa-route-helpers.js');
  await ensureAuthenticatedPage(page);
  const scope = await ensureScopedRouteContext(page.request);
  let pinned = false;
  await page.route('**/api/devices/android/**', route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (path.endsWith('/emulator/pin')) { pinned = request.postDataJSON().pinned; return json({ ok: true }); }
    if (path.endsWith('/emulator/status')) return json({
      starting: 1, occupied: 1, maxEmulators: 2, avds: [], idleShutdownMs: 1800000,
      queue: { queued: [{ compatiblePosition: 2, moduleId: 'mobile', deadlineAt: new Date(Date.now() + 60000).toISOString() }] },
      running: [{ serial: 'emulator-5554', avd: 'Pixel', ready: true, origin: 'managed', moduleId: 'mobile', pinned, logs: 'boot-completed', lease: { ownerType: 'test-run', expiresAt: new Date(Date.now() + 60000).toISOString() } }],
    });
    if (path.endsWith('/fleet') || path.endsWith('/active')) return json({ devices: [] });
    return json({ ok: true, suites: [], runs: [] });
  });
  await page.goto(buildScopedPanelPath(scope.workspaceKey, scope.folderKey, 'devices'));
  await page.evaluate(async () => {
    await customElements.whenDefined('cr-android-panel');
    const panel = document.createElement('cr-android-panel');
    panel.workspace = '/project-a'; panel.id = 'android-pool-fixture';
    Object.assign(panel.style, { position: 'fixed', inset: '0', zIndex: '100000', background: 'var(--cr-bg)', overflow: 'auto' });
    document.body.append(panel);
  });
  const root = page.locator('#android-pool-fixture');
  const device = root.locator('[data-android-pool-device]');
  await expect(root.locator('[data-android-pool-summary]')).toContainText('1/2');
  await expect(root.locator('[data-android-pool-queue]')).toContainText('mobile');
  await expect(device).toContainText('test-run');
  await expect(device.getByRole('timer')).toContainText('s');
  await device.locator('[data-android-pool-pin]').click();
  await expect.poll(() => pinned).toBe(true);
  await device.locator('[data-android-pool-diagnostics] summary').click();
  await expect(device.locator('pre')).toHaveText('boot-completed');
});

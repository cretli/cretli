import { buildSync } from 'esbuild';
import { compile } from 'sass';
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
  // This fixture mounts a host directly, bypassing lazy registration by the chat history renderer.
  const bundle = buildSync({ entryPoints: ['app_front/features/chat/widgets/cr-chat-widget.js'], bundle: true, write: false, format: 'iife', loader: { '.scss': 'empty' } });
  await page.addStyleTag({ content: compile('app_front/features/devices/desktop-panel.scss').css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(async item => {
    await customElements.whenDefined('cr-chat-widget');
    const host = document.createElement('cr-chat-widget');
    host.widgetId = item.id; host.chatId = item.chatId; host.id = 'android-card-fixture';
    Object.assign(host.style, { position: 'fixed', inset: '0', zIndex: '100000', background: 'var(--cr-bg)', overflow: 'auto' });
    document.body.append(host);
  }, widgetItem);
  const host = page.locator('#android-card-fixture');
  const card = host.locator('cr-android-widget');
  await expect(card.locator('[data-dock-exit]')).toHaveCount(0);
  await card.locator('[data-android-card-refresh]').click();
  await expect(card.locator('img')).toBeVisible();
  await card.locator('[data-remote-connect]').click();
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/frame')).length).toBeGreaterThan(0);
  expect(calls.find(c => c.path.endsWith('/live/start')).body.mode).toBe('observe');
  expect(calls.some(c => c.path.endsWith('/live/input'))).toBe(false);
  await card.locator('[data-remote-control]').click();
  await expect(card.getByRole('alert')).toContainText('device-busy');
  busy = false;
  await card.locator('[data-remote-control]').click();
  await expect(card.locator('.desktop-viewport')).toHaveClass(/control/);
  await card.locator('img').tap();
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/input')).length).toBe(1);
  await card.locator('[data-remote-fullscreen]').click();
  await expect.poll(() => card.locator('.desktop-session').evaluate(el => el.matches(':fullscreen'))).toBe(true);
  await card.locator('[data-dock-exit]').click();
  await expect.poll(() => page.evaluate(() => document.fullscreenElement)).toBe(null);
  await page.evaluate(() => Object.defineProperty(document, 'fullscreenEnabled', { configurable: true, value: false }));
  await card.locator('[data-remote-fullscreen]').click();
  const filled = card.locator('.desktop-session.filled');
  await expect.poll(() => filled.evaluate(el => el.matches(':popover-open'))).toBe(true);
  await expect(filled.locator('[data-dock-exit]')).toBeVisible();
  await expect(filled.locator('img')).toBeVisible();
  await filled.locator('.android-nav').getByRole('button', { name: /^(Back|Wstecz)$/ }).click();
  await expect(filled.locator('cr-bar-input')).toHaveCount(0);
  const dock = filled.locator('.desktop-fs-dock');
  const handle = await dock.locator('.desktop-dock-handle').boundingBox();
  await page.mouse.move(handle.x + 5, handle.y + 5);
  await page.mouse.down();
  await page.mouse.move(60, 180);
  await page.mouse.up();
  expect((await dock.boundingBox()).y).toBeGreaterThan(100);
  await dock.getByRole('button', { name: /Minimize toolbar|Zwiń pasek/ }).click();
  await expect(dock.locator('[data-dock-keyboard]')).toHaveCount(0);
  await dock.getByRole('button', { name: /Expand toolbar|Rozwiń pasek/ }).click();
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/input')).length).toBe(2);
  await card.locator('[data-dock-keyboard]').click();
  await filled.locator('cr-bar-input input').fill('hello');
  await filled.locator('cr-bar-input input').press('Enter');
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/input')).length).toBe(3);
  await page.keyboard.press('Escape');
  await expect(filled).toHaveCount(0);
  await card.evaluate(el => { el.hidden = true; });
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(false);
  expect(calls.some(c => c.path.endsWith('/live/stop'))).toBe(true);
  await card.evaluate(el => { el.hidden = false; el.chatId = 'project-b'; });
  // A transformed, short chat container must not clip the covering view; losing the session closes it.
  await host.evaluate(el => Object.assign(el.style, { transform: 'translateZ(0)', height: '320px' }));
  await card.locator('[data-remote-connect]').click();
  await card.locator('[data-remote-fullscreen]').click();
  await expect.poll(() => filled.evaluate(el => el.getBoundingClientRect().height)).toBeGreaterThan(800);
  expired = true;
  await expect(filled).toHaveCount(0);
  await expect(card.getByRole('alert')).toContainText('session-expired');
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(false);
  widgetItem.state = 'expired';
  await host.evaluate(el => el.load({ force: true }));
  await expect(card.locator('[data-remote-control]')).toHaveAttribute('disabled', '');
  expect(calls.filter(c => c.path.endsWith('/live/input')).every(c => c.chat === 'project-a')).toBe(true);
  expect(calls.some(c => c.path.endsWith('/live/start') && c.chat === 'project-b')).toBe(true);
  expired = false;
  widgetItem.state = 'live';
  await host.evaluate(el => el.load({ force: true }));
  await card.locator('[data-remote-connect]').click();
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(true);
  widgetItem.state = 'expired';
  await host.evaluate(el => el.load({ force: true }));
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(false);
  widgetItem.state = 'live';
  await host.evaluate(el => el.load({ force: true }));
  await card.locator('[data-remote-connect]').click();
  await expect.poll(() => card.evaluate(el => el.live.connected)).toBe(true);
  const stops = calls.filter(c => c.path.endsWith('/live/stop')).length;
  await host.evaluate(el => el.remove());
  await expect.poll(() => calls.filter(c => c.path.endsWith('/live/stop')).length).toBeGreaterThan(stops);


});

test('live actions draw the glow, the pointer and gestures over the picture', async ({ page }) => {
  await ensureAuthenticatedPage(page);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0u8AAAAASUVORK5CYII=', 'base64');
  let seq = 0, answer = null, size = ['1080', '2400'];
  const pending = [];
  const flush = () => { if (answer && pending.length) { answer(pending.splice(0)); answer = null; } };
  const send = (event, phase, action) => { pending.push({ seq: ++seq, action: action || seq, phase, tool: 'x', actor: 'agent', ...event }); flush(); return seq; };
  await page.route('**/api/devices/android/live/**', async route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1);
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) }).catch(() => {});
    if (name === 'start') return json({ id: 'session' });
    if (name === 'frame') return route.fulfill({ contentType: 'image/png', body: png, headers: { 'X-Android-Width': size[0], 'X-Android-Height': size[1] } });
    if (name === 'events') { answer = events => json({ events }); return flush(); }
    return json({ ok: true });
  });
  const bundle = buildSync({ entryPoints: ['app_front/features/chat/widgets/android/cr-android-widget.js'], bundle: true, write: false, format: 'iife', loader: { '.scss': 'empty' } });
  for (const file of ['desktop-panel', 'android-live-actions']) await page.addStyleTag({ content: compile(`app_front/features/devices/${file}.scss`).css });
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(() => {
    const card = document.createElement('cr-android-widget');
    Object.assign(card, { serial: 'emulator-5554', chatId: 'project-a', id: 'actions-fixture' });
    Object.assign(card.style, { position: 'fixed', inset: '0', zIndex: '100000', background: 'var(--cr-bg)', overflow: 'auto' });
    document.body.append(card);
  });
  const card = page.locator('#actions-fixture'), glow = card.locator('.android-action-glow');
  const shot = async name => { if (process.env.CHAT_E2E_SHOTS) { await page.waitForTimeout(700); await card.screenshot({ path: `${process.env.CHAT_E2E_SHOTS}/${name}.png` }); } };
  await card.locator('[data-remote-connect]').click();
  await expect(card.locator('.desktop-viewport img')).toBeVisible();
  await expect(glow).toHaveCount(0);

  const tap = { kind: 'tap', point: { x: 0.25, y: 0.5 }, box: { x: 0.1, y: 0.45, w: 0.3, h: 0.1 } };
  const first = send(tap, 'start');
  await expect(glow).toHaveAttribute('data-tone', 'agent');
  const ring = card.locator('.android-action-ring');
  await expect(ring).toBeVisible();
  const centre = async (locator) => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };
  const picture = await card.locator('.desktop-viewport img').boundingBox();
  await expect.poll(async () => Math.abs((await centre(ring)).x - (picture.x + picture.width * 0.25))).toBeLessThan(2);
  expect(Math.abs((await centre(ring)).y - (picture.y + picture.height * 0.5))).toBeLessThan(2);
  // Markers never take the touch away from the picture.
  expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('.android-action-layer, .android-action-glow') === null, await centre(ring))).toBe(true);
  await shot('tap');
  send(tap, 'result', first);

  const swipe = send({ kind: 'swipe', from: { x: 0.5, y: 0.8 }, to: { x: 0.5, y: 0.3 } }, 'start');
  const trail = card.locator('.android-action-trail');
  // Turned upwards, half the picture long.
  await expect.poll(async () => Math.abs((await trail.boundingBox())?.height - picture.height * 0.5)).toBeLessThan(4);
  await shot('swipe');
  send({ kind: 'swipe' }, 'error', swipe);
  await expect(glow).toHaveAttribute('data-tone', 'error');
  await shot('error');
  await expect(glow).toHaveCount(0, { timeout: 7000 });
  send({ kind: 'text', length: 12, actor: 'human' }, 'start');
  await expect(glow).toHaveAttribute('data-tone', 'human');
  await expect(card.locator('.android-action-badge')).toContainText('12');
  await shot('human');

  // A rotated and zoomed picture: the marker stays on the same point of the image.
  size = ['2400', '1080'];
  await expect.poll(async () => { const b = await card.locator('.desktop-viewport img').boundingBox(); return b.width > b.height; }).toBe(true);
  await card.getByRole('button', { name: /^(Zoom in|Powiększ)/ }).click();
  send({ ...tap, orientation: 'landscape' }, 'start');
  await expect.poll(async () => {
    const image = await card.locator('.desktop-viewport img').boundingBox(), spot = await centre(ring);
    return Math.hypot(spot.x - (image.x + image.width * 0.25), spot.y - (image.y + image.height * 0.5));
  }).toBeLessThan(3);
  expect((await card.locator('.desktop-viewport img').boundingBox()).width).toBeGreaterThan((await card.locator('.desktop-viewport').boundingBox()).width);
  await shot('landscape');
  await card.locator('[data-remote-connect]').click();
  await expect(glow).toHaveCount(0);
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

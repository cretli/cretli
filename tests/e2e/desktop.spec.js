import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';
import { compile } from 'sass';
import sharp from 'sharp';

const desktopCss = compile('app_front/features/devices/desktop-panel.scss').css;

const harness = buildSync({
  stdin: { resolveDir: process.cwd(), contents: "import './app_front/features/devices/desktopPanel.js'; import './app_front/features/chat/widgets/desktop/cr-desktop-widget.js';" },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;
const png = await sharp({ create: { width: 192, height: 108, channels: 3, background: '#888' } }).png().toBuffer();
const portraitPng = await sharp({ create: { width: 108, height: 226, channels: 3, background: '#888' } }).png().toBuffer();

test.use({ serviceWorkers: 'block' });

async function fixture(page, { enabled = true, delayedStart = false, virtual = false, portrait = false, linux = false, consent = false, video = undefined, monitors = undefined } = {}) {
  const catalog = { displays: [
    { id: '\\\\.\\DISPLAY1', primary: true, virtualDisplay: false, width: 1920, height: 1080, modes: [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }] },
    ...(virtual ? [{ id: '\\\\.\\DISPLAY3', primary: false, virtualDisplay: true, width: 1920, height: 1080, modes: [{ width: 604, height: 1252 }, { width: 1920, height: 1080 }] }] : []),
  ] };
  const calls = [];
  await page.route('**/__desktop-test', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>:root { --cr-space-1:4px; --cr-space-2:8px; --cr-space-3:12px; --cr-space-4:16px; } .chat-list-modal { position:fixed; z-index:20200; } ${desktopCss}</style></head><body><section id="desktop-panel" class="panel active" style="width:400px"><cr-desktop-panel></cr-desktop-panel></section><script src="/__desktop-test.js"></script></body></html>` }));
  await page.route('**/__desktop-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('**/api/desktop/**', async (route) => {
    const action = route.request().url().split('/').at(-1);
    const data = route.request().postDataJSON();
    calls.push({ action, data });
    if (['displays', 'display', 'restore'].includes(action)) return route.fulfill({ json: monitors ? { ...catalog, monitors: monitors.list, monitor: '' } : catalog });
    if (action === 'monitor') { monitors.current = data.monitor; return route.fulfill({ json: { ...catalog, monitors: monitors.list, monitor: data.monitor } }); }
    if (action === 'frame') return route.fulfill(portrait
      ? { contentType: 'image/png', body: portraitPng }
      : { contentType: 'image/png', body: png });
    if (action === 'start' && delayedStart) await new Promise((resolve) => setTimeout(resolve, 300));
    return route.fulfill({ status: action === 'start' && consent ? 409 : 200, json: action === 'status' ? { enabled, supported: true, platform: linux ? 'linux' : 'windows', video, stream: await page.evaluate(() => Boolean(window.desktopSockets)) } : action === 'start' && consent ? { error: 'consent-required' } : action === 'start' ? { id: 'test-session' } : { ok: true } });
  });
  await page.goto('/__desktop-test');
  const panel = page.locator('cr-desktop-panel');
  await expect(panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ })).toBeVisible();
  return { panel, calls };
}

test('Linux status shows the consent-required message after a refused start', async ({ page }) => {
  const { panel } = await fixture(page, { linux: true, consent: true });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect(panel).toContainText(/Confirm screen sharing at the computer|Potwierdź udostępnianie ekranu przy komputerze/);
});

test('a connected Linux session has no secure desktop or resolution sections', async ({ page }) => {
  const { panel, calls } = await fixture(page, { linux: true });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect(panel.locator('.desktop-viewport')).toBeVisible();
  await expect.poll(() => calls.some((c) => c.action === 'displays')).toBe(true);
  await expect(panel.getByText(/Windows display and resolution|Ekran i rozdzielczość Windows/)).toHaveCount(0);
  await expect(panel.getByText(/UAC prompts and lock screen|Okna UAC i ekran blokady/i)).toHaveCount(0);
});

for (const [name, video, expected] of [
  ['a working encoder', { available: true, encoder: 'h264_nvenc' }, /encodes on the computer|kodowany jest na komputerze/],
  ['no encoder', { available: false, reason: 'no-encoder' }, /No working H\.264 encoder|nie znaleziono działającego kodera/],
  ['no ffmpeg', { available: false, reason: 'ffmpeg-missing' }, /sudo apt install ffmpeg/],
]) {
  test(`the Linux format hint follows the video status: ${name}`, async ({ page }) => {
    // Headless Chromium builds may lack WebCodecs; the hint under test sits behind that check.
    await page.addInitScript(() => { window.VideoDecoder ||= function VideoDecoder() {}; });
    const { panel } = await fixture(page, { linux: true, video });
    await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
    await expect(panel.locator('.desktop-viewport')).toBeVisible();
    await panel.locator('.desktop-viewport').scrollIntoViewIfNeeded();
    const heading = panel.getByText(/^(Connection and image|Połączenie i obraz)$/);
    if (!await heading.isVisible()) await panel.locator('cr-icon-button[aria-expanded]').first().click();
    await heading.click();
    await expect(panel).toContainText(expected);
    await expect(panel).not.toContainText(/winget/);
  });
}

test('desktop is view-only until opted in; pointer/text input, Escape and leaving panel release the session', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  const image = panel.locator('.desktop-viewport'); await expect(image).toBeVisible();
  await image.click();
  expect(calls.filter((c) => c.action === 'input')).toHaveLength(0);
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'control' && c.data.enabled)).toBe(true);
  await image.click();
  await expect.poll(() => calls.filter((c) => c.action === 'input' && c.data.event.type === 'pointer').length).toBeGreaterThanOrEqual(2);
  await panel.getByRole('button', { name: /^Keyboard$|^Klawiatura$/ }).click();
  await panel.getByRole('textbox').fill('Zażółć');
  // Live typing forwards edits directly; no Send action is needed.
  await expect.poll(() => calls.some((c) => c.data?.event?.text === 'Zażółć')).toBe(true);
  await image.focus(); await page.keyboard.press('Escape');
  await expect(panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ })).toBeVisible();
  await expect.poll(() => calls.some((c) => c.action === 'control' && !c.data.enabled)).toBe(true);
  await panel.evaluate((p) => { p.backgroundMinutes = 0; });
  await page.locator('#desktop-panel').evaluate((el) => el.classList.remove('active'));
  await expect.poll(() => calls.some((c) => c.action === 'stop')).toBe(true);
  await expect(image).toHaveCount(0);
});

test('disabled server prevents connecting', async ({ page }) => {
  const { panel, calls } = await fixture(page, { enabled: false });
  await expect(panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ })).toBeDisabled();
  expect(calls.some((c) => c.action === 'start')).toBe(false);
});

test('portrait mobile desktop keeps a bounded preview and allows page scrolling beside it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel, calls } = await fixture(page, { portrait: true });
  await page.locator('#desktop-panel').evaluate((el) => {
    document.body.style.margin = '0';
    el.style.cssText = 'width:100%;height:500px;overflow:auto';
  });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  const viewport = panel.locator('.desktop-viewport');
  await expect.poll(() => viewport.evaluate((el) => el.getBoundingClientRect().height / el.getBoundingClientRect().width)).toBeGreaterThan(2);
  const rect = await viewport.boundingBox();
  expect(rect.height).toBeLessThanOrEqual(844 * 0.48 + 1);
  const click = panel.getByRole('button', { name: /^(Left click|Lewy klik)$/ });
  expect((await click.boundingBox()).y).toBeGreaterThan(rect.y);
  await viewport.scrollIntoViewIfNeeded();
  const scroller = page.locator('#desktop-panel');
  await scroller.evaluate((el) => { el.scrollTop = Math.min(120, el.scrollHeight - el.clientHeight); });
  const before = await scroller.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(0);
  const preview = await panel.locator('.desktop-preview').boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const point = (y) => ({ id: 1, x: preview.x + 4, y });
  const start = Math.max(50, preview.y + 25);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(start)] });
  for (let step = 1; step <= 6; step++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(start + step * 25)] });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(before);
  expect(calls.some((c) => c.data?.event?.type === 'pointer')).toBe(false);
  await click.click();
  await expect.poll(() => calls.some((c) => c.data?.event?.action === 'down')).toBe(true);
});

test('late connection completion after unmount is stopped', async ({ page }) => {
  const { panel, calls } = await fixture(page, { delayedStart: true });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'start')).toBe(true);
  await panel.evaluate((el) => el.remove());
  await expect.poll(() => calls.some((c) => c.action === 'stop')).toBe(true);
  expect(calls.some((c) => c.action === 'frame')).toBe(false);
});

test('view-only preview swipes scroll the page and full screen overlays collapsible controls', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel, calls } = await fixture(page, { portrait: true });
  const scroller = page.locator('#desktop-panel');
  await scroller.evaluate((el) => {
    document.body.style.margin = '0';
    el.style.cssText = 'width:100%;height:500px;overflow:auto';
  });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  const viewport = panel.locator('.desktop-viewport');
  await expect(viewport).toHaveClass(/page-scroll/);
  await viewport.scrollIntoViewIfNeeded();
  const before = await scroller.evaluate((el) => el.scrollTop);
  const rect = await viewport.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const point = (y) => ({ id: 1, x: rect.x + rect.width / 2, y });
  const start = Math.max(40, rect.y + 30);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(start)] });
  for (let step = 1; step <= 6; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(start + step * 20)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeLessThan(before);
  expect(calls.some((c) => c.data?.event?.type === 'pointer')).toBe(false);
  const afterUp = await scroller.evaluate((el) => el.scrollTop);
  const nextRect = await viewport.boundingBox();
  const downStart = Math.min(475, nextRect.y + nextRect.height - 25);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(downStart)] });
  for (let step = 1; step <= 6; step++) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(downStart - step * 20)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => scroller.evaluate((el) => el.scrollTop)).toBeGreaterThan(afterUp);
  await panel.getByRole('button', { name: /^Full screen$|^Pełny ekran$/ }).click();
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
  const floating = panel.locator('.desktop-fs-dock');
  await expect(floating).toBeVisible();
  await expect(panel.locator('.desktop-fs-popover')).toHaveCount(0);
  expect((await viewport.boundingBox()).height).toBeGreaterThan(800);
  await floating.getByRole('button', { name: /^Controls$|^Sterowanie$/ }).click();
  await expect(panel.locator('.desktop-fs-popover')).toBeVisible();
  const overlay = await panel.locator('.desktop-fs-popover').boundingBox();
  expect(overlay.y).toBeLessThan((await viewport.boundingBox()).y + 150);
  await floating.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'control' && c.data.enabled)).toBe(true);
  await floating.getByRole('button', { name: /Exit full screen|Wyjdź z pełnego ekranu/ }).click();
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  await panel.getByRole('button', { name: /^Scroll page$|^Przewijanie strony$/ }).click();
  await expect(viewport).toHaveClass(/page-scroll/);
});

test('without the Fullscreen API the view covers the page, and one monitor can be chosen there', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false }));
  const { panel, calls } = await fixture(page, { linux: true, monitors: { list: [{ id: 'DP-2' }, { id: 'DP-3' }] } });
  // A transformed, clipped ancestor must not confine the view.
  await page.locator('#desktop-panel').evaluate((el) => { el.style.cssText = 'width:300px;height:400px;overflow:hidden;transform:translateX(5px)'; });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect(panel.locator('.desktop-viewport')).toBeVisible();
  await panel.locator('.desktop-session').evaluate((el) => el.querySelector('.mdi-fullscreen').closest('cr-icon-button').click());
  const session = panel.locator('.desktop-session');
  await expect.poll(() => session.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 844 });
  const floating = panel.locator('.desktop-fs-dock');
  await floating.getByRole('button', { name: /^Controls$|^Sterowanie$/ }).click();
  await floating.getByRole('button', { name: /^Monitor$/ }).click();
  await page.getByRole('option', { name: /DP-3/ }).click();
  await expect.poll(() => calls.find((c) => c.action === 'monitor')?.data.monitor).toBe('DP-3');
  await floating.getByRole('button', { name: /Exit full screen|Wyjdź z pełnego ekranu/ }).click();
  await expect(session).not.toHaveClass(/filled/);
  await expect(floating).toBeHidden();
  await expect.poll(async () => (await session.boundingBox()).width).toBeLessThan(320);
});

test('after a monitor change clicks wait until the new monitor is on screen', async ({ page }) => {
  const { panel, calls } = await fixture(page, { linux: true, monitors: { list: [{ id: 'DP-2' }, { id: 'DP-3' }] } });
  const presses = () => calls.filter((c) => c.action === 'input' && c.data.event.type === 'pointer' && c.data.event.action === 'down').length;
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  const view = panel.locator('.desktop-viewport');
  await expect.poll(() => calls.some((c) => c.action === 'control')).toBe(true);
  await view.click();
  await expect.poll(presses).toBe(1);
  let show, asked;
  const shown = new Promise((resolve) => { show = resolve; });
  const requested = new Promise((resolve) => { asked = resolve; });
  // Holds every picture requested after the change.
  await page.route('**/api/desktop/frame', async (route) => {
    if (calls.some((c) => c.action === 'monitor')) { if (route.request().postDataJSON().force) asked(); await shown; }
    await route.fallback();
  });
  await panel.getByRole('button', { name: /^Monitor$/ }).click();
  await page.getByRole('option', { name: /DP-3/ }).click();
  await requested;
  await view.click();
  const key = panel.getByRole('button', { name: /^Keyboard$|^Klawiatura$/ });
  await expect(key).toBeVisible();
  expect(await page.evaluate(() => document.querySelector('cr-desktop-panel').awaitingPicture)).toBe(true);
  expect(presses()).toBe(1);
  show();
  await expect.poll(() => page.evaluate(() => document.querySelector('cr-desktop-panel').awaitingPicture)).toBe(false);
  await view.click();
  await expect.poll(presses).toBe(2);
});

test('hiding the computer pointer reconnects, keeps control and is remembered', async ({ page }) => {
  const { panel, calls } = await fixture(page, { linux: true });
  const starts = () => calls.filter((c) => c.action === 'start').map((c) => c.data.hideCursor === true);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  const toggle = panel.getByRole('button', { name: /Hide the computer's pointer|Ukryj kursor komputera/ });
  await toggle.click();
  await expect.poll(starts).toEqual([false, true]);
  await expect.poll(() => calls.filter((c) => c.action === 'control' && c.data.enabled).length).toBe(2);
  await expect(panel.getByRole('button', { name: /Disable control|Wyłącz sterowanie/ })).toBeVisible();
  await page.reload();
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect.poll(starts).toEqual([false, true, true]);
});

test('mobile pinch zooms locally without sending a mouse press, and fit restores the view', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  const viewport = panel.locator('.desktop-viewport'); await viewport.scrollIntoViewIfNeeded();
  const rect = await viewport.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const point = (id, x, y) => ({ id, x: rect.x + x, y: rect.y + y });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(1, 100, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(1, 100, 100), point(2, 200, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(1, 60, 100), point(2, 260, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => panel.locator('.desktop-zoom').textContent()).not.toBe('100%');
  expect(calls.filter((c) => c.data?.event?.action === 'down')).toHaveLength(0);
  await panel.getByRole('button', { name: /Fit screen|Dopasuj ekran/ }).click();
  await expect(panel.locator('.desktop-zoom')).toHaveText('100%');
});

test('touchpad moves without pressing, taps click, and mode changes release a held drag', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await panel.getByRole('button', { name: 'Touchpad', exact: true }).click();
  const viewport = panel.locator('.desktop-viewport'); await viewport.scrollIntoViewIfNeeded();
  const rect = await viewport.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const point = (x, y) => ({ id: 1, x: rect.x + x, y: rect.y + y });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(100, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(150, 120)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => calls.some((c) => c.data?.event?.action === 'move')).toBe(true);
  expect(calls.some((c) => c.data?.event?.action === 'down')).toBe(false);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(100, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => calls.filter((c) => c.data?.event?.action === 'down').length).toBe(1);
  await panel.getByRole('button', { name: /^(Drag|Przeciągnij)$/ }).click();
  await expect(panel.getByRole('button', { name: /^(Drop|Upuść)$/ })).toBeVisible();
  const releases = calls.filter((c) => c.data?.event?.type === 'release').length;
  await panel.getByRole('button', { name: /^(Mouse|Mysz)$/ }).click();
  await expect.poll(() => calls.filter((c) => c.data?.event?.type === 'release').length).toBeGreaterThan(releases);
  await expect(panel.getByRole('button', { name: /^(Drag|Przeciągnij)$/ })).toBeVisible();
});


test('resolution controls apply only the reviewed mode and select a virtual monitor independently', async ({ page }) => {
  const { panel, calls } = await fixture(page, { virtual: true });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Windows display and resolution|Ekran i rozdzielczość Windows/ }).click();
  await panel.getByRole('button', { name: /^(Display type|Rodzaj ekranu)$/ }).click();
  await page.getByRole('option', { name: /Virtual monitor \(separate screen\)|Wirtualny monitor \(osobny ekran\)/ }).click();
  await panel.getByRole('button', { name: /Match phone|Dopasuj do telefonu/ }).click();
  expect(calls.some((c) => c.action === 'display')).toBe(false);
  await panel.getByRole('button', { name: /Apply to Windows|Zastosuj w Windows/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'display')).toBe(true);
  const selected = calls.find((c) => c.action === 'display').data.selection;
  expect(selected.target).toBe('virtual'); expect(selected.device).toBe('\\\\.\\DISPLAY3');
  await panel.getByRole('button', { name: /Restore original modes|Przywróć oryginalne tryby/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'restore')).toBe(true);
});

test('missing virtual driver explains setup and does not apply a physical mode', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Windows display and resolution|Ekran i rozdzielczość Windows/ }).click();
  await panel.getByRole('button', { name: /^(Display type|Rodzaj ekranu)$/ }).click();
  await page.getByRole('option', { name: /Virtual monitor \(separate screen\)|Wirtualny monitor \(osobny ekran\)/ }).click();
  await expect(panel.getByRole('button', { name: /Install virtual display in Windows|Zainstaluj wirtualny ekran w Windows/ })).toBeVisible();
  await expect(panel.getByRole('button', { name: /Apply to Windows|Zastosuj w Windows/ })).toHaveCount(0);
  expect(calls.some((c) => c.action === 'display')).toBe(false);
  await panel.getByRole('button', { name: /Install virtual display in Windows|Zainstaluj wirtualny ekran w Windows/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'install')).toBe(true);
  expect(calls.find((c) => c.action === 'install').data.width).toBeGreaterThanOrEqual(320);
});

async function mockDesktopSocket(page, { holdFrames = false } = {}) {
  await page.addInitScript(({ png, holdFrames }) => {
    window.desktopHoldFrames = holdFrames;
    window.desktopSockets = [];
    window.WebSocket = class {
      constructor() { this.readyState = 0; this.sent = []; window.desktopSockets.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
      send(raw) {
        const msg = JSON.parse(raw); this.sent.push(msg);
        if (msg.type === 'hello') {
          this.onmessage?.({ data: JSON.stringify({ type: 'ready' }) });
          const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0)), frame = new Uint8Array(20 + bytes.length);
          frame[0] = 1; frame.set(bytes, 20); this.frameData = frame.buffer;
          if (!window.desktopHoldFrames) this.frame();
        }
      }
      frame() { this.onmessage?.({ data: this.frameData }); }
      close() { this.readyState = 3; this.onclose?.({ code: 1000 }); }
      drop(code = 4410) { this.readyState = 3; this.onclose?.({ code }); }
    };
  }, { png: png.toString('base64'), holdFrames });
}

test('panel reconnects with stable client, resumes lost responses, stops after replacement and manual connect stays manual', async ({ page }) => {
  await mockDesktopSocket(page);
  const { panel, calls } = await fixture(page);
  let starts = 0, activeSession = null, orphan = null, orphanResumed = false;
  await page.route('**/api/desktop/stop', (route) => {
    if (activeSession?.id === route.request().postDataJSON().id) activeSession = null;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/desktop/start', async (route) => {
    const data = route.request().postDataJSON(); calls.push({ action: 'start', data }); starts++;
    if (starts === 4) activeSession = { id: 'widget-session', client: 'other-widget-client' };
    if (data.resume && activeSession && activeSession.client !== data.client) return route.fulfill({ status: 409, json: { error: 'session-replaced' } });
    if (starts === 3) {
      orphanResumed = Boolean(orphan && activeSession?.id === orphan.id && data.resume === true && data.client === orphan.client);
      if (!orphanResumed) return route.fulfill({ status: 409, json: { error: 'session-replaced' } });
    }
    activeSession = { id: `session-${starts}`, client: data.client };
    if (starts === 2) { orphan = { ...activeSession }; return route.abort('failed'); }
    return route.fulfill({ json: { id: activeSession.id } });
  });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect.poll(() => page.evaluate(() => window.desktopSockets.length)).toBe(1);
  await page.evaluate(() => window.desktopSockets.at(-1).drop(1006));
  await expect.poll(() => starts).toBe(3);
  expect(orphanResumed).toBe(true);
  expect(orphan.id).toBe('session-2');
  await expect.poll(() => page.evaluate(() => document.querySelector('cr-desktop-panel').session)).toBe('session-3');
  const initial = calls.filter((c) => c.action === 'start');
  expect(initial.map((c) => c.data.resume)).toEqual([false, true, true]);
  expect(new Set(initial.map((c) => c.data.client)).size).toBe(1);
  await page.evaluate(() => window.desktopSockets.at(-1).drop());
  await expect.poll(() => starts).toBe(4);
  await expect(panel).toContainText(/opened elsewhere|otwarty w innym miejscu/);
  await page.waitForTimeout(1400); expect(starts).toBe(4);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect.poll(() => starts).toBe(5);
  expect(calls.filter((c) => c.action === 'start').at(-1).data.resume).toBe(false);
});

test('panel resumes its client after background keepalive fails', async ({ page }) => {
  await mockDesktopSocket(page);
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await expect.poll(() => calls.filter((c) => c.action === 'start').length).toBe(1);
  await page.route('**/api/desktop/keepalive', (route) => route.fulfill({ status: 410, json: { error: 'session-expired' } }));
  await panel.evaluate(async (p) => { await p.enterBackground(); await p.leaveBackground(); });
  await expect.poll(() => calls.filter((c) => c.action === 'start').length).toBe(2);
  const starts = calls.filter((c) => c.action === 'start');
  expect(starts[1].data).toEqual({ client: starts[0].data.client, resume: true });
});

test('native desktop widget mounts without start, confirms takeover, crops, controls only after opt-in and stops on state change', async ({ page }) => {
  await mockDesktopSocket(page);
  const calls = [];
  await page.route('**/__desktop-widget', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><style>${desktopCss}</style></head><body><div style="width:390px"><cr-desktop-widget></cr-desktop-widget></div><script src="/__desktop-test.js"></script></body></html>` }));
  await page.route('**/__desktop-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('**/api/desktop/**', (route) => {
    const action = route.request().url().split('/').at(-1); calls.push({ action, data: route.request().postDataJSON() });
    return route.fulfill({ json: action === 'status' ? { enabled: true, supported: true, session: 'own' } : action === 'start' ? { id: 'widget-session' } : { ok: true } });
  });
  await page.goto('/__desktop-widget');
  const widget = page.locator('cr-desktop-widget');
  await widget.evaluate((w) => { w.props = { title: 'Save and publish', region: { x: .2, y: .1, w: .6, h: .8 } }; });
  await expect.poll(() => calls.length).toBe(1); expect(calls[0].action).toBe('status');
  await Promise.all([page.waitForEvent('dialog').then((dialog) => dialog.dismiss()), widget.getByRole('button', { name: /^(Connect|Połącz)$/ }).click()]);
  await expect(widget.getByRole('button', { name: /^(Connect|Połącz)$/ })).toBeEnabled();
  expect(calls.some((c) => c.action === 'start')).toBe(false);
  await Promise.all([page.waitForEvent('dialog').then((dialog) => dialog.accept()), widget.getByRole('button', { name: /^(Connect|Połącz)$/ }).click()]);
  await expect(widget.locator('canvas')).toBeVisible();
  await expect.poll(() => widget.evaluate((w) => Boolean(w.frame?.width === 192 && w.session.frameAvailable))).toBe(true);
  expect(await widget.locator('canvas').evaluate((c) => [c.width, c.height, c.getContext('2d').getImageData(1, 1, 1, 1).data[3]])).toEqual([115, 86, 255]);
  await expect(widget.getByRole('button', { name: /Enable control|Włącz sterowanie/ })).toBeEnabled();
  await widget.locator('canvas').click();
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(0);
  await widget.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'control')).toBe(true);
  const picture = await widget.locator('canvas').boundingBox();
  await widget.locator('canvas').click({ position: { x: picture.width * .25, y: picture.height * .75 } });
  await expect.poll(() => page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(1);
  const events = await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && ['down', 'up'].includes(m.event.action)).map((m) => m.event));
  expect(events[0].x).toBeCloseTo(.35, 1); expect(events[0].y).toBeCloseTo(.7, 1);
  expect(events[0].action).toBe('down'); expect(events.at(-1)).toEqual({ ...events[0], action: 'up' });
  await widget.getByRole('button', { name: /^(Whole desktop|Cały ekran)$/ }).click();
  expect(await widget.evaluate((w) => w.region)).toEqual({ x: 0, y: 0, w: 1, h: 1 });
  expect(await widget.locator('canvas').evaluate((c) => [c.width, c.height])).toEqual([192, 108]);
  await widget.getByRole('button', { name: /Restore agent region|Przywróć wycinek agenta/ }).click();
  expect(await widget.evaluate((w) => w.region)).toEqual({ x: .2, y: .1, w: .6, h: .8 });
  // F2: resync keeps the human crop and never converts a selection gesture to a click.
  await widget.evaluate(async (w) => {
    w.setCrop({ x: .1, y: .2, w: .5, h: .4 }); await w.updateComplete;
    w.props = structuredClone(w.props); await w.updateComplete;
  });
  expect(await widget.evaluate((w) => w.region)).toEqual({ x: .1, y: .2, w: .5, h: .4 });
  await widget.getByRole('button', { name: /Select region|Zaznacz wycinek/ }).click();
  const box = await widget.locator('canvas').boundingBox();
  await page.mouse.move(box.x + 70, box.y + 40); await page.mouse.down();
  await widget.evaluate(async (w) => { w.props = structuredClone(w.props); await w.updateComplete; });
  expect(await widget.evaluate((w) => w.selecting)).toBe(true);
  await page.mouse.move(box.x + 74, box.y + 42); await page.mouse.up();
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(1);
  await widget.getByRole('button', { name: /Restore agent region|Przywróć wycinek agenta/ }).click();
  const cropBox = await widget.locator('canvas').boundingBox();
  await page.mouse.move(cropBox.x + 70, cropBox.y + 40); await page.mouse.down();
  await widget.evaluate(async (w) => { w.props = { ...w.props, region: { x: .1, y: .1, w: .5, h: .5 } }; await w.updateComplete; });
  expect(await widget.evaluate((w) => w.drag)).toBe(null);
  await page.mouse.up();
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(2);
  // The changed crop let go of the button; the late mouse-up must not become a click elsewhere.
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input').some((m) => m.event.type === 'release'))).toBe(true);
  await widget.evaluate((w) => { w.live = false; });
  await expect.poll(() => calls.some((c) => c.action === 'stop')).toBe(true);
  await expect(widget.locator('canvas')).toHaveCount(0);
  expect(calls.filter((c) => c.action === 'start')[0].data.resume).toBe(false);
});


test('F3/F4 native card gates controls on drawn frames and keeps disabled help after hiding', async ({ page }) => {
  await mockDesktopSocket(page, { holdFrames: true });
  let enabled = false;
  await page.route('**/__desktop-state', (route) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="en"><head><style>${desktopCss}</style></head><body><div style="width:390px"><cr-desktop-widget></cr-desktop-widget></div><script src="/__desktop-test.js"></script></body></html>` }));
  await page.route('**/__desktop-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('**/api/desktop/**', (route) => {
    const action = route.request().url().split('/').at(-1);
    return route.fulfill({ json: action === 'status' ? { enabled, supported: true, session: 'none' } : action === 'start' ? { id: 'state-session' } : { ok: true } });
  });
  await page.goto('/__desktop-state'); const widget = page.locator('cr-desktop-widget');
  await expect(widget).toContainText(/Desktop is disabled|Pulpit jest wyłączony/);
  const docs = widget.getByRole('link', { name: /Desktop documentation|Dokumentacja Pulpitu/ });
  await expect(docs).toBeVisible(); const href = await docs.getAttribute('href');
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true }); document.dispatchEvent(new Event('visibilitychange'));
    Object.defineProperty(document, 'hidden', { value: false, configurable: true }); document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect(docs).toHaveAttribute('href', href);
  await expect(widget).toContainText(/Desktop is disabled|Pulpit jest wyłączony/);
  await expect(widget.getByRole('button', { name: /^(Connect|Połącz)$/ })).toHaveCount(0);
  enabled = true; await widget.evaluate((w) => w.session.load());
  await widget.getByRole('button', { name: /^(Connect|Połącz)$/ }).click();
  await expect.poll(() => widget.evaluate((w) => w.session.ready)).toBe(true);
  const control = widget.getByRole('button', { name: /Enable control|Włącz sterowanie/ });
  await expect(control).toBeDisabled();
  await page.evaluate(() => window.desktopSockets[0].frame());
  await expect(control).toBeEnabled(); await control.click();
  await page.evaluate(() => window.desktopSockets[0].onmessage({ data: JSON.stringify({ type: 'desktop', name: 'Winlogon' }) }));
  await expect(widget).toContainText(/Desktop locked|Pulpit zablokowany/);
  const count = await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length);
  await widget.locator('canvas').click();
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(count);
  await page.evaluate(() => window.desktopSockets[0].onmessage({ data: JSON.stringify({ type: 'desktop', name: 'Default' }) }));
  await widget.locator('canvas').click();
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(count);
  await page.evaluate(() => window.desktopSockets[0].frame());
  await expect.poll(() => widget.evaluate((w) => w.session.canInteract)).toBe(true);
  await widget.locator('canvas').click();
  expect(await page.evaluate(() => window.desktopSockets[0].sent.filter((m) => m.type === 'input' && m.event.action === 'down').length)).toBe(count + 1);
});

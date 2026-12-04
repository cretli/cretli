import { test, expect } from '@playwright/test';
import { buildSync } from 'esbuild';

const harness = buildSync({
  stdin: { resolveDir: process.cwd(), contents: "import './app_front/features/devices/desktopPanel.js';" },
  bundle: true, write: false, format: 'iife', platform: 'browser', loader: { '.scss': 'empty' },
}).outputFiles[0].text;
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

test.use({ serviceWorkers: 'block' });

async function fixture(page, { enabled = true, delayedStart = false, virtual = false, portrait = false } = {}) {
  const catalog = { displays: [
    { id: '\\\\.\\DISPLAY1', primary: true, virtualDisplay: false, width: 1920, height: 1080, modes: [{ width: 1280, height: 720 }, { width: 1920, height: 1080 }] },
    ...(virtual ? [{ id: '\\\\.\\DISPLAY3', primary: false, virtualDisplay: true, width: 1920, height: 1080, modes: [{ width: 604, height: 1252 }, { width: 1920, height: 1080 }] }] : []),
  ] };
  const calls = [];
  await page.route('**/__desktop-test', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><section id="devices-panel" class="active" style="width:400px"><cr-desktop-panel></cr-desktop-panel></section><script src="/__desktop-test.js"></script></body></html>' }));
  await page.route('**/__desktop-test.js', (route) => route.fulfill({ contentType: 'text/javascript', body: harness }));
  await page.route('**/api/desktop/**', async (route) => {
    const action = route.request().url().split('/').at(-1);
    const data = route.request().postDataJSON();
    calls.push({ action, data });
    if (['displays', 'display', 'restore'].includes(action)) return route.fulfill({ json: catalog });
    if (action === 'frame') return route.fulfill(portrait
      ? { contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="2256"><rect width="1080" height="2256" fill="gray"/></svg>' }
      : { contentType: 'image/png', body: png });
    if (action === 'start' && delayedStart) await new Promise((resolve) => setTimeout(resolve, 300));
    return route.fulfill({ json: action === 'status' ? { enabled, supported: true } : action === 'start' ? { id: 'test-session' } : { ok: true } });
  });
  await page.goto('/__desktop-test');
  const panel = page.locator('cr-desktop-panel');
  await expect(panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ })).toBeVisible();
  return { panel, calls };
}

test('desktop is view-only until opted in; pointer/text input, Escape and leaving panel release the session', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  const image = panel.locator('img'); await expect(image).toBeVisible();
  await image.click();
  expect(calls.filter((c) => c.action === 'input')).toHaveLength(0);
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'control' && c.data.enabled)).toBe(true);
  await image.click();
  await expect.poll(() => calls.filter((c) => c.action === 'input' && c.data.event.type === 'pointer').length).toBeGreaterThanOrEqual(2);
  await panel.getByRole('button', { name: /^Keyboard$|^Klawiatura$/ }).click();
  await panel.getByRole('textbox').fill('Zażółć');
  await panel.getByRole('button', { name: /Type text|Wpisz tekst/ }).click();
  await expect.poll(() => calls.some((c) => c.data?.event?.text === 'Zażółć')).toBe(true);
  await image.focus(); await page.keyboard.press('Escape');
  await expect(panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ })).toBeVisible();
  await expect.poll(() => calls.some((c) => c.action === 'control' && !c.data.enabled)).toBe(true);
  await page.locator('#devices-panel').evaluate((el) => el.classList.remove('active'));
  await expect.poll(() => calls.some((c) => c.action === 'stop')).toBe(true);
  await expect(image).toHaveCount(0);
});

test('disabled server prevents connecting', async ({ page }) => {
  const { panel, calls } = await fixture(page, { enabled: false });
  await expect(panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ })).toBeDisabled();
  expect(calls.some((c) => c.action === 'start')).toBe(false);
});

test('portrait mobile desktop keeps controls above a bounded preview and allows page scrolling beside it', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { panel, calls } = await fixture(page, { portrait: true });
  await page.locator('#devices-panel').evaluate((el) => {
    document.body.style.margin = '0';
    el.style.cssText = 'width:100%;height:100dvh;overflow:auto';
  });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  const viewport = panel.locator('.viewport');
  await expect.poll(() => viewport.evaluate((el) => el.getBoundingClientRect().height / el.getBoundingClientRect().width)).toBeGreaterThan(2);
  const rect = await viewport.boundingBox();
  expect(rect.height).toBeLessThanOrEqual(844 * 0.48 + 1);
  const click = panel.getByRole('button', { name: /^(Left click|Lewy klik)$/ });
  expect((await click.boundingBox()).y).toBeLessThan(rect.y);
  await viewport.scrollIntoViewIfNeeded();
  const scroller = page.locator('#devices-panel');
  const before = await scroller.evaluate((el) => el.scrollTop);
  expect(before).toBeGreaterThan(0);
  const preview = await panel.locator('.preview').boundingBox();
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
  const scroller = page.locator('#devices-panel');
  await scroller.evaluate((el) => {
    document.body.style.margin = '0';
    el.style.cssText = 'width:100%;height:500px;overflow:auto';
  });
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  const viewport = panel.locator('.viewport');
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
  const floating = panel.locator('.floating');
  await expect(floating).toBeVisible();
  await expect(panel.locator('.controls')).toBeHidden();
  expect((await viewport.boundingBox()).height).toBeGreaterThan(800);
  await floating.getByRole('button', { name: /^Controls$|^Sterowanie$/ }).click();
  await expect(panel.locator('.controls')).toBeVisible();
  const overlay = await panel.locator('.controls').boundingBox();
  expect(overlay.y).toBeLessThan((await viewport.boundingBox()).y + 150);
  await floating.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await expect.poll(() => calls.some((c) => c.action === 'control' && c.data.enabled)).toBe(true);
  await floating.getByRole('button', { name: /Exit full screen|Wyjdź z pełnego ekranu/ }).click();
  await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(false);
  await panel.getByRole('button', { name: /^Scroll page$|^Przewijanie strony$/ }).click();
  await expect(viewport).toHaveClass(/page-scroll/);
});

test('mobile pinch zooms locally without sending a mouse press, and fit restores the view', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  const viewport = panel.locator('.viewport'); await viewport.scrollIntoViewIfNeeded();
  const rect = await viewport.boundingBox();
  const cdp = await page.context().newCDPSession(page);
  const point = (id, x, y) => ({ id, x: rect.x + x, y: rect.y + y });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(1, 100, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point(1, 100, 100), point(2, 200, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [point(1, 60, 100), point(2, 260, 100)] });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await expect.poll(() => panel.locator('.zoom').textContent()).not.toBe('100%');
  expect(calls.filter((c) => c.data?.event?.action === 'down')).toHaveLength(0);
  await panel.getByRole('button', { name: /Fit screen|Dopasuj ekran/ }).click();
  await expect(panel.locator('.zoom')).toHaveText('100%');
});

test('touchpad moves without pressing, taps click, and mode changes release a held drag', async ({ page }) => {
  const { panel, calls } = await fixture(page);
  await panel.getByRole('button', { name: /Connect to desktop|Połącz z pulpitem/ }).click();
  await panel.getByRole('button', { name: /Enable control|Włącz sterowanie/ }).click();
  await panel.getByRole('button', { name: 'Touchpad', exact: true }).click();
  const viewport = panel.locator('.viewport'); await viewport.scrollIntoViewIfNeeded();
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
